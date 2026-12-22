import {
  MercadoPagoConfig,
  Payment as MPPayment,
  PaymentRefund as MPPaymentRefund,
} from "mercadopago";
import { Prisma } from "@prisma/client";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import { AppError } from "../errors/AppError.js";
import { prisma } from "../lib/prisma.js";
import { UserRepository } from "../repositories/UserRepository.js";
import { OFFLINE_TOTEM_PAYMENT_METHOD } from "../validators/orderSchemas.js";
import {
  PromotionRepository,
  findPromoPrice,
} from "../repositories/PromotionRepository.js";
import { OrderRepository } from "../repositories/OrderRepository.js";
import { PaymentRepository } from "../repositories/PaymentRepository.js";
import { ExpenseService } from "./ExpenseService.js";
import { DeliveryService } from "./DeliveryService.js";
import { PaymentSettingsService } from "./PaymentSettingsService.js";
import {
  MercadoPagoPointService,
  paymentIsFromPos,
  terminalInTotemPos,
} from "./MercadoPagoPointService.js";

// Forma de pagamento gravada no pedido quando a maquininha do delivery cobra.
import {
  MP_PAYMENT_TYPE_METHOD,
  mpOrderPaymentType,
  mpPaymentType,
} from "../lib/terminalPaymentType.js";
import {
  EXTERNAL_MOTOBOY_ID,
  isExternalMotoboy,
} from "../lib/externalMotoboy.js";
import { ifoodService } from "./IfoodService.js";
import {
  ensureOrderNumberReady,
  nextOrderNumber,
  orderNumberKind,
} from "../lib/orderNumber.js";

export { nextOrderNumber };
import {
  emitOrderAccepted,
  emitOrderCreated,
  emitMotoboyLocation,
  emitOrderStatusUpdated,
  emitPaymentUpdated,
} from "../realtime/socketServer.js";

const ORDER_TRANSITIONS = {
  RECEBIDO: ["PREPARANDO"],
  PREPARANDO: ["PRONTO"],
  PRONTO: ["SAIU_PARA_ENTREGA"],
  SAIU_PARA_ENTREGA: ["ENTREGUE"],
  ENTREGUE: [],
  CANCELADO: [],
};

const PHONE_ROLES = new Set(["ADMIN", "FUNCIONARIO", "ATENDENTE", "PAINEL_DELIVERY"]);

// Tira o "CPF na nota" (pedidos do iFood) das notas
const withoutCpf = (notes) =>
  notes == null
    ? notes
    : String(notes)
        .split("|")
        .filter((part) => !/^\s*CPF na nota:/i.test(part))
        .join("|");

// O que a TV do salão precisa: número, nome do cliente, status e, no iFood, se
// o cliente retira no balcão (a TV só mostra totem e retirada)
const TV_NOTE_PARTS = /^\s*(Cliente:|Pedido no Caixa|Pedido feito no Totem|Pedido iFood #|Retirada no balcão\s*$)/i;
function tvView(o) {
  return {
    id: o.id,
    number: o.number,
    status: o.status,
    mesaId: o.mesaId,
    comandaId: o.comandaId,
    mesa: o.mesa,
    comanda: o.comanda,
    isPickup: o.isPickup,
    paymentMethod: o.paymentMethod,
    paymentStatus: o.paymentStatus,
    externalSource: o.externalSource,
    externalDisplayId: o.externalDisplayId ?? null,
    externalPayload:
      o.externalPayload?.aceite || o.externalPayload?.offline
        ? {
            ...(o.externalPayload.aceite ? { aceite: true } : {}),
            ...(o.externalPayload.offline
              ? { offline: { number: o.externalPayload.offline.number } }
              : {}),
          }
        : null,
    createdAt: o.createdAt,
    updatedAt: o.updatedAt,
    user: o.user && { id: o.user.id, name: o.user.name },
    notes: String(o.notes ?? "")
      .split("|")
      .filter((part) => TV_NOTE_PARTS.test(part))
      .join("|"),
    items: [],
  };
}

// Perfis que só cuidam do delivery (site e iFood)
const DELIVERY_ONLY_ROLES = new Set(["PAINEL_DELIVERY", "COZINHA_DELIVERY"]);
const isDeliveryOrder = (order) => orderNumberKind(order) === "DELIVERY";

// Formas que a equipe marca à mão (caixa, painel delivery, motoboy)
// Delivery não aceita dinheiro: Pix ou cartão na maquininha
const MANUAL_PAYMENT_METHODS = ["PIX", "CREDITO", "DEBITO"];
// Pedido sem internet que chega depois disso não vai mais para a cozinha.
const OFFLINE_KITCHEN_WINDOW_MS = 15 * 60 * 1000;
// Conferência dos pagamentos do caixa do delivery (tentativas por pagamento)
const RECONCILE_TRIES = new Map();
// Por que um pagamento do caixa do delivery ficou sem pedido (aparece na tela)
export const DELIVERY_PAYMENT_NOTES = new Map();
const RECONCILE_MAX_TRIES = 5;
// Formas que já são cobradas na entrega (dinheiro, cartão na maquininha)
const PAY_ON_DELIVERY_METHODS = ["DINHEIRO", "PRESENCIAL", "PAGAR_DEPOIS"];

const PAYMENT_STATUS_MAP = {
  approved: "APROVADO",
  rejected: "RECUSADO",
  cancelled: "RECUSADO",
  refunded: "ESTORNADO",
  in_process: "PENDENTE",
  pending: "PENDENTE",
};

const deliveryService = new DeliveryService();

// Última posição conhecida de cada motoboy (só em memória: some ao reiniciar,
// e o celular do motoboy reenvia em poucos segundos).
const motoboyLocations = new Map();
const MOTOBOY_LOCATION_TTL_MS = 5 * 60 * 1000;

const getFreshMotoboyLocation = (motoboyId) => {
  const location = motoboyLocations.get(motoboyId);
  if (!location) return null;
  if (Date.now() - new Date(location.updatedAt).getTime() > MOTOBOY_LOCATION_TTL_MS) {
    motoboyLocations.delete(motoboyId);
    return null;
  }
  return location;
};

const isTrackableDelivery = (order) =>
  order?.status === "SAIU_PARA_ENTREGA" &&
  !order.isPickup &&
  Boolean(order.assignedMotoboyId) &&
  !isExternalMotoboy(order.assignedMotoboyId);

const toCents = (value) => Math.round(Number(value) * 100);
const fromCents = (value) => (value / 100).toFixed(2);
const startOfDay = (date) =>
  new Date(date.getFullYear(), date.getMonth(), date.getDate());
const startOfMonth = (date) => new Date(date.getFullYear(), date.getMonth(), 1);
const SUMUP_CHECKOUT_PREFIX = "sumup-checkout:";
const MP_API = "https://api.mercadopago.com";

// Cobrança da maquininha Point pela API de Orders do Mercado Pago ("ORD...").
export const isMercadoPagoOrderId = (value) => /^ORD[A-Z0-9]+$/i.test(String(value ?? ""));

// Reserva do webhook: enquanto o totem espera, consulta o MP no máximo a cada 5 s.
const MP_ORDER_SYNC_INTERVAL_MS = 5000;
const mpOrderLastSync = new Map();

// Como devolver o dinheiro se o pedido pago for cancelado. Só o pagamento
// online (Mercado Pago PIX/cartão e checkout da SumUp) é estornado pela API;
// dinheiro, "pagar depois" e maquininha a loja devolve na mão.
export function getRefundInfo(order) {
  if (order?.paymentStatus !== "APROVADO" || order.externalSource) return null;
  const payment = order.payment ?? null;
  const externalId = String(payment?.externalId ?? "");
  const intent = String(order.terminalIntentId ?? "");

  // Maquininha Mercado Pago Point (API de Orders): estorno total pela order.
  if (isMercadoPagoOrderId(intent)) {
    return { tipo: "AUTOMATICO", provedor: "MERCADO_PAGO_POINT", transacao: intent };
  }
  if (payment?.provider === "MERCADO_PAGO" && !intent && /^\d+$/.test(externalId)) {
    return { tipo: "AUTOMATICO", provedor: "MERCADO_PAGO", transacao: externalId };
  }
  if (
    payment?.provider === "SUMUP" &&
    intent.startsWith(SUMUP_CHECKOUT_PREFIX) &&
    externalId.startsWith("sumup:")
  ) {
    return {
      tipo: "AUTOMATICO",
      provedor: "SUMUP",
      transacao: externalId.slice("sumup:".length),
    };
  }
  return { tipo: "MANUAL", provedor: payment?.provider ?? null };
}

const PROVIDER_LABELS = {
  MERCADO_PAGO: "Mercado Pago",
  MERCADO_PAGO_POINT: "Mercado Pago",
  SUMUP: "SumUp",
};

const isMercadoPagoInternalReference = (value) =>
  !!value && /^INSTORE-/i.test(String(value));

// Categorias de produto cobradas como adicional dentro do item do pedido.
const PAID_COMPLEMENT_CATEGORIES = [
  "complemento milkshake",
  "complemento acai premium",
  "complemento acai sugestao",
];

const normalizeCategory = (category) =>
  String(category ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "");

function isPaidComplementCategory(category) {
  const normalized = normalizeCategory(category);
  return PAID_COMPLEMENT_CATEGORIES.some((needle) => normalized.includes(needle));
}

// Açaí puro: nenhum complemento incluso. Os complementos que no outro açaí são
// inclusos ("complemento acai") são cobrados um a um pelo preço deste adicional.
const ACAI_PURO_PRODUCT_ID = "db_acai_puro";
const ACAI_PURO_COMPLEMENT_ADDON_ID = "db_addon_acai_complemento_puro";
const ACAI_PURO_COMPLEMENT_DEFAULT_PRICE = 2.5;

function isIncludedAcaiComplementCategory(category) {
  const normalized = normalizeCategory(category);
  return normalized.includes("complemento acai") && !isPaidComplementCategory(category);
}


export class OrderService {
  constructor(
    orderRepository = new OrderRepository(),
    productRepositoryOrPaymentRepository = new PaymentRepository(),
    paymentRepository = null,
    expenseService = new ExpenseService(),
    paymentSettingsService = new PaymentSettingsService(),
    mercadoPagoPointService = new MercadoPagoPointService(),
  ) {
    this.mercadoPagoPointService = mercadoPagoPointService;
    this.orderRepository = orderRepository;
    this.paymentRepository =
      paymentRepository ?? productRepositoryOrPaymentRepository;
    this.expenseService = expenseService;
    this.paymentSettingsService = paymentSettingsService;
  }

  async createOrder({
    userId,
    mesaId,
    comandaId,
    deliveryAddress,
    notes,
    items,
    paymentMethod,
    deliveryFee,
    deliveryLat,
    deliveryLon,
    isPickup,
    contactPhone,
  }) {
    if (!userId && !mesaId && !comandaId) {
      throw new AppError(
        "Pedido deve ser vinculado a um usuario, mesa ou comanda.",
        422,
      );
    }

    if (!items?.length) {
      throw new AppError("Pedido deve conter ao menos 1 item.", 422);
    }

    // A tabela de promoções precisa existir antes da transação: um erro de
    // consulta lá dentro derrubaria o pedido inteiro.
    await new PromotionRepository().ensureTable().catch((error) => {
      console.warn("[createOrder] promoções indisponíveis:", error.message);
    });
    const numberReady = await ensureOrderNumberReady();

    // Entrega: só em Cornélio Procópio, com frete fixo definido aqui (o valor
    // do site é ignorado). Retirada, mesa e comanda não pagam frete.
    if (paymentMethod === "PAGAR_DEPOIS" && !mesaId && !comandaId) {
      throw new AppError("Forma de pagamento inválida.", 422);
    }

    const isDelivery = Boolean(userId) && !mesaId && !comandaId && !isPickup;
    if (isDelivery) {
      if (!String(deliveryAddress ?? "").trim()) {
        throw new AppError("Informe a rua e o número para a entrega.", 422);
      }
      deliveryFee = deliveryService.fixedDeliveryFee();
      // Coordenadas só ajudam o mapa do motoboy; sem elas o pedido segue igual.
      if (deliveryLat == null || deliveryLon == null) {
        const coords = await deliveryService.geocodeAddressBestEffort(deliveryAddress);
        deliveryLat = coords?.lat;
        deliveryLon = coords?.lon;
      }
    } else if (deliveryFee != null) {
      deliveryFee = 0;
    }

    const order = await prisma.$transaction(
      async (tx) => {
        const normalizedItems = [];

        for (const item of items) {
          const normalized = await this.#normalizeItemInTransaction(tx, item);
          normalizedItems.push(normalized);
        }

        // Total cobrado = itens + frete (igual ao total dos pedidos do iFood)
        const totalCents =
          normalizedItems.reduce((acc, item) => acc + item.totalPriceCents, 0) +
          toCents(deliveryFee ?? 0);

        const paymentPayload = {
          provider: "MERCADO_PAGO",
          amount: new Prisma.Decimal(fromCents(totalCents)),
          status: "PENDENTE",
          payload: {
            paymentMethod: paymentMethod || "nao_informado",
          },
        };

        // Loja (mesa, comanda, totem, balcão) 1 a 99; delivery 200 a 299
        const number = numberReady
          ? await nextOrderNumber(
              tx,
              orderNumberKind({ mesaId, comandaId, notes, paymentMethod }),
            )
          : null;

        const orderCreateData = {
          ...(number != null ? { number } : {}),
          ...(userId ? { userId } : {}),
          ...(mesaId ? { mesaId } : {}),
          ...(comandaId ? { comandaId } : {}),
          deliveryAddress: deliveryAddress ?? null,
          notes,
          status: "RECEBIDO",
          total: new Prisma.Decimal(fromCents(totalCents)),
          paymentStatus: "PENDENTE",
          ...(isPickup != null ? { isPickup } : {}),
          ...(isPickup
            ? {}
            : {
                deliveryCode: String(Math.floor(1000 + Math.random() * 9000)),
              }),
          ...(paymentMethod != null ? { paymentMethod } : {}),
          ...(deliveryFee != null
            ? { deliveryFee: new Prisma.Decimal(deliveryFee) }
            : {}),
          ...(deliveryLat != null ? { deliveryLat } : {}),
          ...(deliveryLon != null ? { deliveryLon } : {}),
          ...(contactPhone ? { contactPhone } : {}),
          items: {
            create: normalizedItems.map((item) => ({
              quantity: item.quantity,
              unitPrice: new Prisma.Decimal(fromCents(item.unitPriceCents)),
              totalPrice: new Prisma.Decimal(fromCents(item.totalPriceCents)),
              productId: item.productId,
              addons: item.addons,
              removedIngredients: item.removedIngredients,
              notes: item.notes ?? null,
            })),
          },
          payment: {
            create: paymentPayload,
          },
        };

        try {
          return await tx.order.create({
            data: orderCreateData,
            include: {
              items: true,
              payment: true,
              user: {
                select: {
                  id: true,
                  name: true,
                  email: true,
                  role: true,
                },
              },
            },
          });
        } catch (error) {
          if (!this.#isMissingColumnError(error)) {
            throw error;
          }

          console.warn(
            "[OrderService.createOrder] Fallback por coluna ausente no banco:",
            error.message,
          );

          const orderColumns = await this.#getTableColumns(tx, "Order");
          const compatibleOrderData = this.#buildOrderDataForColumns(
            orderCreateData,
            orderColumns,
          );

          try {
            return await tx.order.create({
              data: compatibleOrderData,
              include: {
                items: true,
                payment: true,
              },
            });
          } catch (compatError) {
            if (!this.#isMissingColumnError(compatError)) {
              throw compatError;
            }

            console.warn(
              "[OrderService.createOrder] Fallback sem nested payment por coluna ausente:",
              compatError.message,
            );

            const dataWithoutNestedPayment = { ...compatibleOrderData };
            delete dataWithoutNestedPayment.payment;

            const createdOrder = await tx.order.create({
              data: dataWithoutNestedPayment,
              include: { items: true },
            });

            try {
              await tx.payment.create({
                data: {
                  orderId: createdOrder.id,
                  ...paymentPayload,
                },
              });
            } catch (paymentError) {
              if (!this.#isMissingColumnError(paymentError)) {
                throw paymentError;
              }

              console.warn(
                "[OrderService.createOrder] Payment não criado por schema legado:",
                paymentError.message,
              );
            }

            return { ...createdOrder, payment: null };
          }
        }
      },
      { timeout: 30000 },
    );

    emitOrderCreated({
      orderId: order.id,
      number: order.number ?? null,
      userId: order.userId,
      mesaId: order.mesaId,
      comandaId: order.comandaId,
      status: order.status ?? "RECEBIDO",
      total: Number(order.total ?? 0),
      kind: orderNumberKind({ mesaId, comandaId, notes, paymentMethod }),
    });

    return order;
  }

  // Pedido pago online é estornado antes de cancelar: se o estorno falhar,
  // o pedido continua como estava e a tela mostra o erro.
  async cancelOrder(orderId, { motivo, user } = {}) {
    const order = await this.orderRepository.findById(orderId);

    if (!order) {
      throw new AppError("Pedido não encontrado.", 404);
    }

    // Pedido do iFood só cancela pelo iFood (com o motivo de lá): cancelado só
    // aqui, ficaria ativo no iFood com o cliente esperando.
    if (order.externalSource === "IFOOD" && user) {
      throw new AppError(
        "Pedido do iFood: use “Cancelar pedido” no card do iFood (o motivo vai para o iFood).",
        409,
      );
    }
    if (DELIVERY_ONLY_ROLES.has(user?.role) && !isDeliveryOrder(order)) {
      throw new AppError("Esse pedido é da loja: quem cancela é o caixa.", 403);
    }

    if (order.status === "ENTREGUE") {
      throw new AppError("Pedido já entregue não pode ser cancelado.", 409);
    }

    if (order.status === "CANCELADO") {
      throw new AppError("Pedido já está cancelado.", 409);
    }

    const refund = getRefundInfo(order);
    let estorno = refund && { tipo: refund.tipo, provedor: refund.provedor };
    const refunded = refund?.tipo === "AUTOMATICO";

    if (refunded) {
      const result = await this.#refundPayment(order, refund);
      estorno = { ...estorno, id: result.id, valor: Number(order.total) };
      await this.paymentRepository.updateStatus(orderId, "ESTORNADO");
      await this.orderRepository.updatePaymentStatus(orderId, "ESTORNADO");
    }

    const updatedOrder = await this.orderRepository.updateStatus(
      orderId,
      "CANCELADO",
    );

    await this.orderRepository
      .mergeExternalPayload(orderId, {
        cancelamentoLoja: {
          motivo: String(motivo ?? "").trim().slice(0, 300) || null,
          por: user?.email ?? null,
          em: new Date().toISOString(),
          estorno,
        },
      })
      .catch((error) =>
        console.error("[cancelOrder] motivo não salvo:", error.message),
      );

    emitOrderStatusUpdated({
      orderId: updatedOrder.id,
      userId: order.userId,
      previousStatus: order.status,
      status: "CANCELADO",
      paymentWasPending: order.paymentStatus === "PENDENTE",
    });

    if (refunded) {
      emitPaymentUpdated({
        orderId,
        userId: order.userId,
        paymentStatus: "ESTORNADO",
      });
    }

    return {
      ...updatedOrder,
      ...(refunded ? { paymentStatus: "ESTORNADO" } : {}),
      estorno,
    };
  }

  // Painel Delivery aceita o pedido do site ou do iFood. Só depois disso a
  // cozinha delivery vê o pedido. No aceite o atendente diz se o cliente já
  // pagou (e como) ou se paga na entrega; o pedido do iFood é confirmado lá.
  async acceptOrder(orderId, { pagamento, formaPagamento, user } = {}) {
    const order = await this.orderRepository.findById(orderId);
    if (!order) throw new AppError("Pedido não encontrado.", 404);
    if (order.mesaId || order.comandaId) {
      throw new AppError("Pedido de mesa ou comanda não passa pelo painel delivery.", 409);
    }
    if (order.status === "CANCELADO") throw new AppError("Esse pedido foi cancelado.", 409);
    if (order.externalPayload?.aceite) return { ...order, aceito: true };

    if (order.externalSource === "IFOOD") {
      await ifoodService.confirmarPedido(orderId);
    } else if (pagamento === "PAGO" && order.paymentStatus !== "APROVADO") {
      if (!MANUAL_PAYMENT_METHODS.includes(formaPagamento)) {
        throw new AppError("Escolha como o cliente pagou.", 422);
      }
      await this.adminSetPaymentStatus(orderId, "APROVADO", formaPagamento);
    } else if (
      pagamento === "NA_ENTREGA" &&
      order.paymentStatus !== "APROVADO" &&
      !PAY_ON_DELIVERY_METHODS.includes(order.paymentMethod)
    ) {
      // Era online (Pix/cartão) e não pagou: o motoboy cobra na entrega
      await this.adminSetPaymentStatus(orderId, "PENDENTE", "PAGAR_DEPOIS");
    }

    const aceite = {
      em: new Date().toISOString(),
      por: user?.name || user?.email || null,
    };
    await this.orderRepository.mergeExternalPayload(orderId, { aceite });
    // Aceito no painel já entra em preparo: a cozinha delivery não tem mais
    // a etapa "Recebido"
    let status = order.status;
    if (order.status === "RECEBIDO") {
      try {
        await this.updateOrderStatus(orderId, "PREPARANDO");
        status = "PREPARANDO";
      } catch (err) {
        console.warn(`[aceite] Pedido ${orderId} não foi para preparo:`, err.message);
      }
    }
    emitOrderAccepted({ orderId, userId: order.userId, aceito: true });
    return {
      ...order,
      status,
      aceito: true,
      externalPayload: { ...(order.externalPayload ?? {}), aceite },
    };
  }

  async #refundPayment(order, refund) {
    const label = PROVIDER_LABELS[refund.provedor] ?? refund.provedor;
    try {
      if (refund.provedor === "MERCADO_PAGO_POINT") {
        const mpToken = await this.paymentSettingsService.getMercadoPagoAccessToken();
        if (!mpToken) throw new Error("Mercado Pago não configurado");
        // Estorno total: corpo vazio. Mesma chave em toda tentativa.
        const response = await fetch(
          `${MP_API}/v1/orders/${encodeURIComponent(refund.transacao)}/refund`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${mpToken}`,
              "X-Idempotency-Key": `cancel-${order.id}`,
            },
          },
        );
        const body = await response.json().catch(() => ({}));
        if (!response.ok) {
          const code = body?.errors?.[0]?.code ?? body?.code;
          // Já estornado antes (ex.: pelo painel): segue o cancelamento.
          if (code !== "order_already_refunded") {
            throw new Error(
              body?.errors?.[0]?.message ?? body?.message ?? `HTTP ${response.status}`,
            );
          }
        }
        const refundId = body?.transactions?.refunds?.[0]?.id ?? null;
        return { id: refundId != null ? String(refundId) : null };
      }
      if (refund.provedor === "MERCADO_PAGO") {
        const mpToken = await this.paymentSettingsService.getMercadoPagoAccessToken();
        if (!mpToken) throw new Error("Mercado Pago não configurado");
        const client = new MercadoPagoConfig({ accessToken: mpToken });
        // Mesma chave em toda tentativa: repetir não estorna duas vezes
        const result = await new MPPaymentRefund(client).create({
          payment_id: refund.transacao,
          requestOptions: { idempotencyKey: `cancel-${order.id}` },
        });
        return { id: result?.id != null ? String(result.id) : null };
      }

      const { client } = await this.paymentSettingsService.requireSumUpClient();
      const result = await client.refundTransaction(refund.transacao);
      return { id: result?.id != null ? String(result.id) : null };
    } catch (error) {
      const detail =
        error?.cause?.[0]?.description ?? error?.message ?? "erro desconhecido";
      console.error(
        `[cancelOrder] estorno ${refund.provedor} do pedido ${order.id} falhou:`,
        detail,
      );
      throw new AppError(
        `Não foi possível estornar o pagamento na ${label} (${detail}). O pedido NÃO foi cancelado; tente de novo ou estorne pelo painel da ${label}.`,
        502,
      );
    }
  }

  async updateOrderStatus(orderId, nextStatus, user = null) {
    const order = await this.orderRepository.findById(orderId);

    if (!order) {
      throw new AppError("Pedido não encontrado.", 404);
    }

    if (order.status === nextStatus) {
      return order;
    }

    const delivery = isDeliveryOrder(order);
    if (user?.role === "COZINHA" && delivery) {
      throw new AppError("Pedido de delivery é do Painel Delivery.", 403);
    }
    if (user?.role === "COZINHA_DELIVERY" && !delivery) {
      throw new AppError("Pedido da loja é da cozinha do salão.", 403);
    }
    // Painel Delivery cuida do pedido inteiro: preparo, pronto e despacho
    if (user?.role === "PAINEL_DELIVERY" && !delivery) {
      throw new AppError("Pedido da loja não é do Painel Delivery.", 403);
    }
    // Site e iFood só andam depois de aceitos no Painel Delivery
    if (
      delivery &&
      order.status === "RECEBIDO" &&
      !order.externalPayload?.aceite &&
      !order.externalPayload?.confirmado // confirmado no iFood
    ) {
      throw new AppError("Aceite o pedido no Painel Delivery primeiro.", 409);
    }
    // Entrega do nosso motoboy termina com o código do cliente
    if (
      nextStatus === "ENTREGUE" &&
      delivery &&
      !order.isPickup &&
      order.externalSource !== "IFOOD" &&
      order.assignedMotoboyId &&
      !isExternalMotoboy(order.assignedMotoboyId)
    ) {
      throw new AppError("Confirme a entrega com o código do cliente.", 409);
    }

    const allowedTransitions = [...(ORDER_TRANSITIONS[order.status] ?? [])];

    if (
      order.status === "PREPARANDO" &&
      nextStatus === "SAIU_PARA_ENTREGA" &&
      (order.mesaId || order.isPickup)
    ) {
      allowedTransitions.push("SAIU_PARA_ENTREGA");
    }

    if (!allowedTransitions.includes(nextStatus)) {
      throw new AppError(
        `Transicao invalida de ${order.status} para ${nextStatus}.`,
        409,
      );
    }

    // Entrega sem motoboy escolhido sai com "motoboy de fora" (o padrão)
    const isDeliveryDispatch =
      nextStatus === "SAIU_PARA_ENTREGA" && !order.mesaId && !order.isPickup;
    if (isDeliveryDispatch && !order.assignedMotoboyId) {
      await this.orderRepository.assignMotoboy(orderId, EXTERNAL_MOTOBOY_ID);
      order.assignedMotoboyId = EXTERNAL_MOTOBOY_ID;
    }

    const deliveredAt = nextStatus === "ENTREGUE" ? new Date() : null;
    let updatedOrder = await this.orderRepository.updateStatus(
      orderId,
      nextStatus,
      deliveredAt,
    );

    emitOrderStatusUpdated({
      orderId: updatedOrder.id,
      userId: order.userId,
      previousStatus: order.status,
      status: updatedOrder.status,
      isPickup: Boolean(order.isPickup),
      mesaId: order.mesaId ?? null,
    });

    // Motoboy de fora não confirma a entrega: o pedido finaliza ao sair
    if (isDeliveryDispatch && isExternalMotoboy(order.assignedMotoboyId)) {
      updatedOrder = await this.orderRepository.updateStatus(
        orderId,
        "ENTREGUE",
        new Date(),
      );
      emitOrderStatusUpdated({
        orderId: updatedOrder.id,
        userId: order.userId,
        previousStatus: "SAIU_PARA_ENTREGA",
        status: updatedOrder.status,
        isPickup: false,
        mesaId: null,
      });
    }

    return updatedOrder;
  }

  async handlePaymentWebhook(payload) {
    // Formatos suportados:
    // 1. Nova API /v1/orders (MP Point):  { type: "order", action: "order.processed", data: { id: "ORD...", external_reference: "...", status: "processed" } }
    // 2. MP Point legado:                 { type: "point_integration_wh", data: { id: "<intent_id>", payment_id: 123 } }
    // 3. Checkout/PIX (novo):             { type: "payment", data: { id: "<payment_id>" } }
    // 4. Formato antigo (legado):         { resource: "123456", topic: "payment" }

    const isOrderWebhook =
      payload?.type === "order" ||
      payload?.topic === "order" ||
      String(payload?.action ?? "").startsWith("order.") ||
      isMercadoPagoOrderId(payload?.data?.id ?? payload?.id); // nova API /v1/orders
    const isPointWebhook = payload?.type === "point_integration_wh";
    const isLegacyWebhook =
      !!payload?.topic && !!payload?.resource && !payload?.type;

    let providerStatus = "pending";
    // O pedido e o status valem só se vierem da API do Mercado Pago: o aviso
    // pode ser forjado (o número do pedido no corpo é apenas registrado).
    const payloadOrderId =
      payload?.data?.external_reference ??
      payload?.external_reference ??
      payload?.additional_info?.external_reference ??
      payload?.data?.metadata?.order_id ??
      payload?.metadata?.order_id;
    let orderId = null;
    let statusFromPayload = false;
    let externalId = "";
    let deliveryMatch = null;
    let formaPagamento = null; // débito, crédito ou Pix, para o histórico

    const mpToken = await this.paymentSettingsService.getMercadoPagoAccessToken();

    if (isOrderWebhook) {
      // Nova API /v1/orders — o payload já tem tudo que precisamos
      const action = payload?.action ?? "";
      let orderData = { ...(payload?.data ?? {}) };
      orderData.id = orderData.id ?? payload?.id;
      // Status vem da API do MP (igual CompactPay): o aviso só diz qual order
      // olhar. Se a consulta falhar, usa o que veio no aviso.
      const fetched = await this.#fetchMercadoPagoOrder(orderData.id, mpToken);
      if (fetched) {
        orderData = {
          ...orderData,
          status: fetched.status ?? orderData.status,
          external_reference: fetched.external_reference ?? orderData.external_reference,
        };
        if (["processed", "refunded"].includes(fetched.status)) {
          formaPagamento =
            mpOrderPaymentType(fetched) ??
            (await this.#fetchMercadoPagoOrderPaymentType(fetched, mpToken));
        }
      } else {
        statusFromPayload = true;
      }
      externalId = String(orderData.id ?? "");
      orderId = orderId || orderData.external_reference;

      console.log(
        "[webhook] Nova API /v1/orders. action:",
        action,
        "| orderId:",
        orderId,
        "| status:",
        orderData.status,
      );

      // Mapeia status da order para providerStatus
      if (
        orderData.status === "processed" ||
        (!fetched && action === "order.processed")
      ) {
        providerStatus = "approved";
      } else if (
        (!fetched && action === "order.canceled") ||
        orderData.status === "canceled" ||
        orderData.status === "expired"
      ) {
        providerStatus = "cancelled";
      } else if ((!fetched && action === "order.failed") || orderData.status === "failed") {
        providerStatus = "rejected";
      } else if (
        (!fetched && action === "order.refunded") ||
        orderData.status === "refunded"
      ) {
        providerStatus = "refunded";
      } else {
        // order.action_required, at_terminal, created — ainda processando
        providerStatus = "pending";
      }
    } else if (isLegacyWebhook) {
      // Formato antigo: { resource: "156011841118", topic: "payment" }
      // resource pode ser um número ou URL como /v1/payments/123456
      const rawResource = String(payload.resource ?? "");
      const rawPaymentId = rawResource.replace(/\D/g, "") || rawResource;
      externalId = rawPaymentId;

      console.log(
        "[webhook] Formato antigo. topic:",
        payload.topic,
        "paymentId:",
        rawPaymentId,
      );

      if (rawPaymentId && mpToken) {
        try {
          const client = new MercadoPagoConfig({ accessToken: mpToken });
          const paymentApi = new MPPayment(client);
          const paymentData = await paymentApi.get({ id: rawPaymentId });
          formaPagamento = mpPaymentType(paymentData);
          providerStatus = (paymentData.status ?? "pending").toLowerCase();
          const rawRef =
            paymentData.external_reference ||
            paymentData.additional_info?.external_reference;
          // Ignora referências internas do MP (ex: "INSTORE-...") — não são nosso orderId
          const isInternalRef = rawRef && /^INSTORE-/i.test(String(rawRef));
          orderId = orderId || (isInternalRef ? null : await this.#ownOrderRef(rawRef));
          externalId = String(paymentData.id ?? rawPaymentId);
          console.log(
            "[webhook] Legacy payment status:",
            providerStatus,
            "orderId:",
            orderId,
            "ext_ref:",
            paymentData.external_reference,
            "additional_info:",
            JSON.stringify(paymentData.additional_info),
          );

          console.log(
            "[webhook] paymentData.order:",
            JSON.stringify(paymentData.order),
          );

          if (!orderId) {
            orderId = await this.#findOrderIdByTerminalReferences(paymentData);
          }

          // Fallback: busca a Order da nova API /v1/orders usando o order.id do pagamento
          // Isso resolve o caso em que a maquininha (Point) paga via /v1/orders mas o
          // webhook chega no formato legado com external_reference=null
          if (!orderId) {
            const mpOrderId =
              paymentData?.order?.id != null
                ? String(paymentData.order.id)
                : null;
            console.log(
              "[webhook] Tentando fallback via /v1/orders com mpOrderId:",
              mpOrderId,
            );
            if (mpOrderId && mpToken) {
              try {
                // 1. Tenta buscar diretamente na nova API /v1/orders/{id}
                const orderResp = await fetch(
                  `https://api.mercadopago.com/v1/orders/${mpOrderId}`,
                  { headers: { Authorization: `Bearer ${mpToken}` } },
                );
                if (orderResp.ok) {
                  const mpOrder = await orderResp.json();
                  const extRef = mpOrder.external_reference;
                  console.log(
                    "[webhook] /v1/orders extRef:",
                    extRef,
                    "status:",
                    mpOrder.status,
                  );
                  if (extRef && !isMercadoPagoInternalReference(extRef)) {
                    orderId = extRef;
                    console.log(
                      "[webhook] orderId recuperado via /v1/orders:",
                      orderId,
                    );
                  }
                }

                // 2. Se ainda não encontrou, tenta por terminalIntentId no banco
                if (!orderId) {
                  const orderByIntent =
                    await this.orderRepository.findByTerminalIntentId?.(
                      mpOrderId,
                    );
                  if (orderByIntent?.id) {
                    orderId = orderByIntent.id;
                    console.log(
                      "[webhook] orderId recuperado via terminalIntentId:",
                      orderId,
                    );
                  }
                }
              } catch (fe) {
                console.warn(
                  "[webhook] Falha no fallback /v1/orders:",
                  fe.message,
                );
              }
            }
          }

          // Último recurso: pagamento aprovado da maquininha sem external_reference.
          // Busca o pedido PENDENTE mais recente com terminalIntentId que bate com o valor.
          if (!orderId && providerStatus === "approved") {
            const txAmount = paymentData?.transaction_amount;
            if (txAmount != null) {
              const amountCents = toCents(txAmount);
              const orderByAmount =
                await this.orderRepository.findPendingTerminalOrderByAmount?.(
                  amountCents,
                );
              if (orderByAmount?.id) {
                orderId = orderByAmount.id;
                console.log(
                  "[webhook] orderId recuperado por valor do pagamento:",
                  orderId,
                  "| amount:",
                  txAmount,
                );
              } else {
                console.warn(
                  "[webhook] Sem pedido pendente da maquininha com valor R$",
                  txAmount,
                  "— payload ignorado.",
                );
              }
            }
          }
          if (!orderId && providerStatus === "approved") {
            deliveryMatch = await this.#matchDeliveryPayment(paymentData);
            orderId = deliveryMatch?.orderId ?? orderId;
          }
        } catch (e) {
          console.error("[webhook] Falha ao buscar payment legado:", e.message);
        }
      }
    } else if (isPointWebhook) {
      // Para pagamentos da maquininha:
      // 1. Buscar o intent para pegar external_reference e estado
      // 2. Se houver payment_id, buscar o pagamento para confirmar status
      const intentId = payload?.data?.id;
      const paymentId = payload?.data?.payment_id;

      console.log(
        "[webhook] Point webhook. intentId:",
        intentId,
        "paymentId:",
        paymentId,
      );

      if (intentId && mpToken) {
        try {
          const intentResp = await fetch(
            `https://api.mercadopago.com/point/integration-api/payment-intents/${intentId}`,
            { headers: { Authorization: `Bearer ${mpToken}` } },
          );
          const intentData = await intentResp.json();
          // external_reference está na raiz do intent (ou em additional_info para intents antigos)
          orderId =
            orderId ||
            intentData?.external_reference ||
            intentData?.additional_info?.external_reference;
          console.log(
            "[webhook] intent state:",
            intentData?.state,
            "| external_reference:",
            intentData?.external_reference,
            "| additional_info.ext_ref:",
            intentData?.additional_info?.external_reference,
          );
        } catch (e) {
          console.error("[webhook] Falha ao buscar intent:", e.message);
        }
      }

      if (paymentId && mpToken) {
        try {
          const client = new MercadoPagoConfig({ accessToken: mpToken });
          const paymentApi = new MPPayment(client);
          const paymentData = await paymentApi.get({ id: String(paymentId) });
          formaPagamento = mpPaymentType(paymentData);
          providerStatus = (paymentData.status ?? "pending").toLowerCase();
          orderId = orderId || (await this.#ownOrderRef(paymentData.external_reference));
          externalId = String(paymentData.id ?? paymentId);
          console.log(
            "[webhook] Point payment status:",
            providerStatus,
            "orderId:",
            orderId,
          );
        } catch (e) {
          console.error("[webhook] Falha ao buscar payment:", e.message);
          // Derivar status do state do intent apenas como fallback seguro
          const state = String(payload?.data?.state ?? "").toUpperCase();
          if (state === "CANCELED" || state === "CANCELLED")
            providerStatus = "cancelled";
          // Não assume approved para FINISHED — o status real virá do pagamento real
          else providerStatus = "pending";
          externalId = String(paymentId ?? intentId ?? "");
        }
      } else {
        // Sem payment_id ainda — verifica pelo external_reference se FINISHED
        const state = String(payload?.data?.state ?? "").toUpperCase();
        if (state === "CANCELED" || state === "CANCELLED") {
          providerStatus = "cancelled";
        } else if (state === "FINISHED" && orderId) {
          // Busca o pagamento real pelo external_reference para confirmar status
          try {
            const searchUrl = `https://api.mercadopago.com/v1/payments/search?external_reference=${orderId}`;
            const searchResp = await fetch(searchUrl, {
              headers: { Authorization: `Bearer ${mpToken}` },
            });
            if (searchResp.ok) {
              const searchData = await searchResp.json();
              const latestPayment = searchData?.results?.[0];
              if (latestPayment) {
                formaPagamento = mpPaymentType(latestPayment);
                providerStatus = (
                  latestPayment.status ?? "pending"
                ).toLowerCase();
                externalId = String(latestPayment.id ?? "");
                console.log(
                  "[webhook] FINISHED buscado via search, status real:",
                  providerStatus,
                );
              } else {
                providerStatus = "pending";
              }
            } else {
              providerStatus = "pending";
            }
          } catch (se) {
            console.error(
              "[webhook] Falha ao buscar pagamento FINISHED:",
              se.message,
            );
            providerStatus = "pending";
          }
        } else {
          providerStatus = "pending";
        }
        externalId = String(intentId ?? "");
        console.log(
          "[webhook] Point sem payment_id, state:",
          state,
          "-> providerStatus:",
          providerStatus,
        );
      }
    } else {
      // Webhook normal de pagamento (PIX / checkout)
      const rawPaymentId = payload?.data?.id ?? payload?.id;
      externalId = String(rawPaymentId ?? "");

      if (rawPaymentId && mpToken) {
        try {
          const client = new MercadoPagoConfig({ accessToken: mpToken });
          const paymentApi = new MPPayment(client);
          const paymentData = await paymentApi.get({
            id: String(rawPaymentId),
          });
          formaPagamento = mpPaymentType(paymentData);
          providerStatus = (paymentData.status ?? "pending").toLowerCase();
          orderId = orderId || (await this.#ownOrderRef(paymentData.external_reference));
          externalId = String(paymentData.id ?? rawPaymentId);
          if (!orderId && providerStatus === "approved") {
            deliveryMatch = await this.#matchDeliveryPayment(paymentData);
            orderId = deliveryMatch?.orderId ?? orderId;
          }
        } catch {
          // fall through with defaults
        }
      } else {
        providerStatus = String(
          payload?.data?.status ?? payload?.status ?? "pending",
        ).toLowerCase();
        statusFromPayload = true;
      }
    }

    const paymentStatus = PAYMENT_STATUS_MAP[providerStatus] ?? "PENDENTE";

    if (statusFromPayload && paymentStatus !== "PENDENTE") {
      console.warn(
        "[webhook] Status não confirmado na API do Mercado Pago: aviso ignorado.",
        JSON.stringify(payload),
      );
      return { orderId: null, paymentStatus: null, ignored: true };
    }
    if (payloadOrderId && orderId && String(payloadOrderId) !== String(orderId)) {
      console.warn(
        `[webhook] Pedido do aviso (${payloadOrderId}) difere do Mercado Pago (${orderId}): vale o do Mercado Pago.`,
      );
    }

    if (!orderId) {
      // Pode ser um pagamento externo ao sistema (ex: INSTORE do MP) — ignora silenciosamente
      console.warn(
        "[webhook] Sem orderId identificável. Payload ignorado:",
        JSON.stringify(payload),
      );
      return { orderId: null, paymentStatus: null, ignored: true };
    }

    const order = await this.orderRepository.findById(orderId);

    if (!order) {
      throw new AppError("Pedido não encontrado para o webhook recebido.", 404);
    }

    // Pedido já pago (online, no caixa ou com o motoboy) não volta para
    // pendente/recusado por um aviso atrasado (Pix que expirou, cartão
    // recusado antes). Só estorno muda um pedido pago.
    if (order.paymentStatus === "APROVADO" && !["APROVADO", "ESTORNADO"].includes(paymentStatus)) {
      console.warn(
        `[webhook] Pedido ${orderId} já está pago: aviso ${providerStatus} ignorado.`,
      );
      return { orderId, paymentStatus: order.paymentStatus, ignored: true };
    }

    // Pedido do totem: só aprova se o pagamento veio da maquininha e do caixa
    // daquele totem (pode haver vários totens na mesma conta do MP).
    if (paymentStatus === "APROVADO" && order.externalPayload?.totemMaquininha) {
      const check = await this.#checkTotemTerminal(order, mpToken);
      if (!check.ok) {
        console.warn(
          `[webhook] Pedido ${orderId} NÃO aprovado: ${check.reason}. Payload:`,
          JSON.stringify(payload),
        );
        return { orderId, paymentStatus: order.paymentStatus, ignored: true, reason: check.reason };
      }
    }

    await this.paymentRepository.upsertFromWebhook({
      orderId,
      externalId: externalId || null,
      status: paymentStatus,
      payload: formaPagamento ? { ...payload, formaPagamento } : payload,
      amount: order.total,
    });

    if (deliveryMatch?.paymentMethod) {
      await this.orderRepository.updatePaymentStatus(
        orderId,
        paymentStatus,
        deliveryMatch.paymentMethod,
      );
    } else {
      await this.orderRepository.updatePaymentStatus(orderId, paymentStatus);
    }
    console.log(
      `[webhook] ✅ Pedido ${orderId} atualizado para paymentStatus=${paymentStatus} (providerStatus=${providerStatus})`,
    );

    emitPaymentUpdated({
      orderId,
      userId: order.userId,
      paymentStatus,
    });

    return {
      orderId,
      paymentStatus,
    };
  }

  // Pagamento feito direto na maquininha do caixa "Dubob Delivery": dá baixa
  // no pedido de delivery "pagar na entrega" com o mesmo valor. Só quando há
  // um único candidato (ou um único já saiu para entrega) para não errar.
  // A referência do pagamento só vale se for um pedido nosso: a maquininha
  // usada direto (caixa do delivery) manda uma referência própria
  async #ownOrderRef(ref) {
    if (!ref) return null;
    const order = await this.orderRepository.findById?.(String(ref)).catch(() => null);
    return order ? String(ref) : null;
  }

  async #matchDeliveryPayment(paymentData) {
    try {
      const note = (texto) => DELIVERY_PAYMENT_NOTES.set(String(paymentData?.id), texto);
      const pos = await this.mercadoPagoPointService?.getDeliveryPos?.();
      if (!pos) return null;
      if (!paymentIsFromPos(paymentData, pos)) {
        note("O pagamento não veio do caixa do delivery.");
        return null;
      }
      const amount = paymentData?.transaction_amount;
      if (amount == null) return null;

      const candidates =
        (await this.orderRepository.findPendingDeliveryOrdersByAmount?.(toCents(amount))) ?? [];
      let chosen = candidates.length === 1 ? candidates[0] : null;
      if (!chosen && candidates.length > 1) {
        const outForDelivery = candidates.filter((item) => item.status === "SAIU_PARA_ENTREGA");
        if (outForDelivery.length === 1) chosen = outForDelivery[0];
      }
      if (!chosen) {
        note(
          candidates.length === 0
            ? "Nenhum pedido de entrega aceito, não pago, com esse valor nas últimas 24 h."
            : `${candidates.length} pedidos com esse valor: dê baixa manual no certo.`,
        );
        console.warn(
          `[webhook] Maquininha do delivery: R$ ${amount} com ${candidates.length} pedido(s) pendente(s) desse valor — sem baixa automática.`,
        );
        return null;
      }
      console.log(
        `[webhook] Maquininha do delivery: R$ ${amount} -> pedido ${chosen.id}`,
      );
      return {
        orderId: chosen.id,
        paymentMethod: MP_PAYMENT_TYPE_METHOD[paymentData?.payment_type_id] ?? "CREDITO",
      };
    } catch (err) {
      console.warn("[webhook] Falha ao casar pagamento do delivery:", err.message);
      return null;
    }
  }

  // Liga à mão um pagamento do caixa do delivery a um pedido (quando a baixa
  // automática não soube qual era). Confere no Mercado Pago que o pagamento
  // foi aprovado, é do caixa do delivery e tem o valor do pedido.
  async linkDeliveryPayment(paymentId, orderId) {
    const id = String(paymentId ?? "").replace(/\D/g, "");
    if (!id || !orderId) throw new AppError("Escolha o pagamento e o pedido.", 422);

    const order = await this.orderRepository.findById(orderId);
    if (!order) throw new AppError("Pedido não encontrado.", 404);
    if (order.externalSource) throw new AppError("Pedido do iFood é pago no iFood.", 409);
    if (order.status === "CANCELADO") throw new AppError("Esse pedido foi cancelado.", 409);
    if (order.paymentStatus === "APROVADO") throw new AppError("Esse pedido já está pago.", 409);

    const ligado = await prisma.payment.findFirst({
      where: { externalId: id },
      select: { orderId: true },
    });
    if (ligado && ligado.orderId !== orderId) {
      throw new AppError("Esse pagamento já está ligado a outro pedido.", 409);
    }

    const mpToken = await this.paymentSettingsService.getMercadoPagoAccessToken();
    if (!mpToken) throw new AppError("Mercado Pago não configurado.", 422);
    const paymentData = await new MPPayment(new MercadoPagoConfig({ accessToken: mpToken }))
      .get({ id })
      .catch(() => null);
    if (!paymentData) throw new AppError("Pagamento não encontrado no Mercado Pago.", 404);
    if (!["approved", "authorized"].includes(String(paymentData.status))) {
      throw new AppError("Esse pagamento não está aprovado.", 409);
    }
    const pos = await this.mercadoPagoPointService?.getDeliveryPos?.();
    if (!pos || !paymentIsFromPos(paymentData, pos)) {
      throw new AppError("Esse pagamento não é do caixa do delivery.", 409);
    }
    if (toCents(paymentData.transaction_amount) !== toCents(order.total)) {
      throw new AppError("O valor do pagamento é diferente do valor do pedido.", 409);
    }

    const paymentMethod = MP_PAYMENT_TYPE_METHOD[paymentData.payment_type_id] ?? "CREDITO";
    await this.paymentRepository.upsertFromWebhook({
      orderId,
      externalId: id,
      status: "APROVADO",
      payload: { ligadoManualmente: true, paymentType: paymentData.payment_type_id ?? null },
      amount: order.total,
    });
    await this.orderRepository.updatePaymentStatus(orderId, "APROVADO", paymentMethod);
    DELIVERY_PAYMENT_NOTES.delete(id);
    emitPaymentUpdated({ orderId, userId: order.userId, paymentStatus: "APROVADO", paymentMethod });
    return { orderId, paymentId: id, paymentMethod };
  }

  // Garantia da baixa automática: confere os pagamentos aprovados do caixa do
  // delivery que ainda não têm pedido e passa cada um pelo mesmo caminho do
  // aviso do Mercado Pago (se o aviso não chegou ou falhou, a baixa sai aqui).
  async reconcileDeliveryPayments() {
    const result = await this.mercadoPagoPointService?.listDeliveryPayments?.(1);
    const linkedNow = new Set();
    for (const payment of result?.payments ?? []) {
      if (payment.order || payment.status !== "approved") continue;
      const tries = RECONCILE_TRIES.get(payment.id) ?? 0;
      if (tries >= RECONCILE_MAX_TRIES) continue;
      RECONCILE_TRIES.set(payment.id, tries + 1);
      try {
        const done = await this.handlePaymentWebhook({ type: "payment", data: { id: payment.id } });
        if (done?.orderId && !done.ignored) {
          linkedNow.add(String(payment.id));
          console.log(`[caixa delivery] Pagamento ${payment.id} -> pedido ${done.orderId}`);
          RECONCILE_TRIES.set(payment.id, RECONCILE_MAX_TRIES);
          DELIVERY_PAYMENT_NOTES.delete(String(payment.id));
        } else if (!DELIVERY_PAYMENT_NOTES.has(String(payment.id))) {
          DELIVERY_PAYMENT_NOTES.set(
            String(payment.id),
            done?.reason || (done?.orderId ? `Pedido ${done.orderId} não aceitou a baixa.` : "Pagamento sem pedido identificado."),
          );
        }
      } catch (err) {
        DELIVERY_PAYMENT_NOTES.set(String(payment.id), `Erro: ${err.message}`);
        console.warn(`[caixa delivery] Pagamento ${payment.id}:`, err.message);
      }
    }
      // Vários pagamentos do mesmo valor e o mesmo número de pedidos em aberto
    // com esse valor: todos foram pagos, dá baixa em todos (mais antigo com
    // mais antigo). Se os números não batem, fica para alguém confirmar.
    const soltos = (result?.payments ?? []).filter(
      (payment) =>
        !payment.order &&
        !linkedNow.has(String(payment.id)) &&
        ["approved", "authorized"].includes(payment.status),
    );
    const porValor = new Map();
    for (const payment of soltos) {
      const cents = toCents(payment.amount);
      porValor.set(cents, [...(porValor.get(cents) ?? []), payment]);
    }
    for (const [cents, pagamentos] of porValor) {
      if (pagamentos.length < 2) continue;
      const pedidos =
        (await this.orderRepository.findPendingDeliveryOrdersByAmount?.(cents)) ?? [];
      if (pedidos.length !== pagamentos.length) continue;
      const porData = (a, b) => new Date(a) - new Date(b);
      const pagOrdem = [...pagamentos].sort((a, b) => porData(a.date, b.date));
      const pedOrdem = [...pedidos].sort((a, b) => porData(a.createdAt, b.createdAt));
      for (let i = 0; i < pagOrdem.length; i += 1) {
        try {
          await this.linkDeliveryPayment(pagOrdem[i].id, pedOrdem[i].id);
          console.log(`[caixa delivery] ${pagOrdem.length} pagamentos de mesmo valor: ${pagOrdem[i].id} -> ${pedOrdem[i].id}`);
        } catch (err) {
          console.warn(`[caixa delivery] Ligar ${pagOrdem[i].id}:`, err.message);
        }
      }
    }
  }

  async adminSetPaymentStatus(orderId, paymentStatus, paymentMethod, user = null) {
    const order = await this.orderRepository.findById(orderId);
    if (!order) throw new AppError("Pedido não encontrado.", 404);
    if (order.status === "CANCELADO" && paymentStatus === "APROVADO") {
      throw new AppError("Pedido cancelado não pode ser marcado como pago.", 409);
    }
    if (user?.role === "PAINEL_DELIVERY") {
      if (!isDeliveryOrder(order)) {
        throw new AppError("Esse pedido é da loja: o pagamento é com o caixa.", 403);
      }
      if (!["APROVADO", "PENDENTE"].includes(paymentStatus)) {
        throw new AppError("No painel dá só para marcar como pago ou não pago.", 403);
      }
      if (paymentStatus === "APROVADO" && !MANUAL_PAYMENT_METHODS.includes(paymentMethod)) {
        throw new AppError("Delivery não aceita dinheiro: Pix, crédito ou débito.", 422);
      }
    }
    const updated = await this.orderRepository.updatePaymentStatus(
      orderId,
      paymentStatus,
      paymentMethod,
    );
    // Pago ou liberado para a cozinha pelo caixa: cozinha e avisos ficam sabendo
    emitPaymentUpdated({
      orderId,
      userId: order.userId,
      paymentStatus,
      paymentMethod,
    });
    return updated;
  }

  /**
   * Confirmação explícita de pagamento do Checkout Pro.
   * Chamado pelo CheckoutReturnPage quando o MP redireciona de volta com
   * ?status=approved&payment_id=XXX&external_reference=ORDER_ID.
   * Garante que o pedido seja marcado como APROVADO mesmo quando o webhook
   * falha por ter external_reference nulo.
   */
  async confirmCheckoutPayment(orderId, paymentId, user) {
    const order = await this.orderRepository.findById(orderId);
    if (!order) throw new AppError("Pedido não encontrado.", 404);

    // Verifica propriedade: CLIENTE só confirma o próprio pedido
    if (user.role === "CLIENTE" && order.userId !== user.id) {
      throw new AppError("Acesso negado.", 403);
    }

    if (order.paymentStatus === "APROVADO") {
      // Já está pago — retorna sem fazer nada
      return { orderId, paymentStatus: "APROVADO", alreadyPaid: true };
    }

    const mpToken = await this.paymentSettingsService.getMercadoPagoAccessToken();
    if (!mpToken) throw new AppError("Mercado Pago não configurado.", 500);

    const client = new MercadoPagoConfig({ accessToken: mpToken });
    const paymentApi = new MPPayment(client);
    const payment = await paymentApi.get({ id: String(paymentId) });

    console.log(
      `[confirmCheckout] paymentId=${paymentId} status=${payment.status} ext_ref=${payment.external_reference}`,
    );

    if (payment.status !== "approved" && payment.status !== "authorized") {
      return {
        orderId,
        paymentStatus: PAYMENT_STATUS_MAP[payment.status] ?? "PENDENTE",
        alreadyPaid: false,
      };
    }

    // Verificação de segurança: se o MP retornou external_reference,
    // ele deve bater com o orderId informado.
    if (payment.external_reference && payment.external_reference !== orderId) {
      throw new AppError("Referência do pagamento inválida.", 422);
    }

    // Se external_reference é nulo (bug do MP), valida pelo valor do pedido
    if (!payment.external_reference) {
      const mpAmountCents = toCents(payment.transaction_amount);
      const orderAmountCents = toCents(order.total);
      if (Math.abs(mpAmountCents - orderAmountCents) > 1) {
        throw new AppError("Valor do pagamento não confere com o pedido.", 422);
      }
    }

    await this.paymentRepository.upsertFromWebhook({
      orderId,
      externalId: String(payment.id),
      status: "APROVADO",
      payload: payment,
      amount: order.total,
    });

    await this.orderRepository.updatePaymentStatus(orderId, "APROVADO");

    emitPaymentUpdated({
      orderId,
      userId: order.userId,
      paymentStatus: "APROVADO",
    });

    console.log(`[confirmCheckout] ✅ Pedido ${orderId} marcado como APROVADO`);

    return { orderId, paymentStatus: "APROVADO", alreadyPaid: false };
  }

  async listOrdersByUser(userId) {
    return this.orderRepository.findByUserId(userId);
  }

  async listMotoboyOrders(user, origin = null) {
    const orders = await this.orderRepository.findForMotoboy(
      user?.role === "MOTOBOY" ? { assignedMotoboyId: user.id } : {},
    );

    const withCoords = orders.filter(
      (order) => order.deliveryLat != null && order.deliveryLon != null,
    );
    const fromOrigin = origin
      ? await deliveryService.estimateTravelFrom(
          origin,
          withCoords.map((order) => ({
            lat: order.deliveryLat,
            lon: order.deliveryLon,
          })),
        )
      : [];
    const fromOriginById = new Map(
      withCoords.map((order, i) => [order.id, fromOrigin[i] ?? null]),
    );

    return Promise.all(
      orders.map(async ({ deliveryCode, ...order }) => ({
        ...order,
        notes: withoutCpf(order.notes),
        travel: await deliveryService.estimateTravel(
          order.deliveryLat,
          order.deliveryLon,
        ),
        travelFromMotoboy: fromOriginById.get(order.id) ?? null,
      })),
    );
  }

  /**
   * Recebe a posição do motoboy e repassa, com o tempo estimado, para os
   * clientes dos pedidos que ele está entregando.
   */
  async updateMotoboyLocation(user, { lat, lon }) {
    const location = { lat, lon, updatedAt: new Date().toISOString() };
    motoboyLocations.set(user.id, location);

    const orders = (
      await this.orderRepository.findForMotoboy({ assignedMotoboyId: user.id })
    ).filter(
      (order) =>
        !order.isPickup &&
        order.deliveryLat != null &&
        order.deliveryLon != null,
    );

    const travels = await deliveryService.estimateTravelFrom(
      { lat, lon },
      orders.map((order) => ({ lat: order.deliveryLat, lon: order.deliveryLon })),
    );

    orders.forEach((order, i) => {
      emitMotoboyLocation({
        orderId: order.id,
        userId: order.userId,
        ...location,
        travel: travels[i] ?? null,
      });
    });

    return { notifiedOrders: orders.length };
  }

  /** Posição atual do motoboy de um pedido em entrega (para o cliente). */
  async getOrderMotoboyLocation(orderId, user) {
    const order = await this.orderRepository.findById(orderId);
    if (!order) throw new AppError("Pedido não encontrado.", 404);

    if (user?.role === "CLIENTE" && order.userId !== user.id) {
      throw new AppError("Pedido não encontrado.", 404);
    }

    if (!isTrackableDelivery(order)) return null;

    const location = getFreshMotoboyLocation(order.assignedMotoboyId);
    if (!location) return null;

    let travel = null;
    if (order.deliveryLat != null && order.deliveryLon != null) {
      [travel] = await deliveryService.estimateTravelFrom(location, [
        { lat: order.deliveryLat, lon: order.deliveryLon },
      ]);
    }

    return {
      orderId: order.id,
      ...location,
      destination:
        order.deliveryLat != null && order.deliveryLon != null
          ? { lat: order.deliveryLat, lon: order.deliveryLon }
          : null,
      travel,
    };
  }

  async listActiveOrders(user, { unpaidDelivered = false } = {}) {
    console.log("[listActiveOrders] start");
    try {
      const orders = await this.orderRepository.findAllActive({
        unpaidDelivered:
          unpaidDelivered && ["PAINEL_DELIVERY", "ADMIN", "FUNCIONARIO"].includes(user?.role),
      });
      console.log("[listActiveOrders] repository orders count=", orders.length);

      const filtered = orders.filter((o) => {
        if (o.status === "CANCELADO") return false;
        // Totem e balcão (caixa) são pedidos da loja: vão para a cozinha normal
        const isTotemOrder =
          o.paymentMethod === "MAQUININHA_TOTEM" ||
          String(o.notes || "").includes("Pedido feito no Totem") ||
          String(o.notes || "").includes("Pedido no Caixa");
        if (user?.role === "COZINHA_DELIVERY" || user?.role === "PAINEL_DELIVERY") {
          return !o.mesaId && !o.comandaId && !isTotemOrder;
        }
        if (user?.role === "COZINHA") {
          return Boolean(o.mesaId || o.comandaId) || isTotemOrder;
        }
        return true;
      });
      console.log("[listActiveOrders] filtered orders count=", filtered.length);

      if (filtered[0]) {
        console.log("[listActiveOrders] first order snapshot=", {
          id: filtered[0].id,
          status: filtered[0].status,
          paymentStatus: filtered[0].paymentStatus,
          hasUser: Boolean(filtered[0].user),
          hasMesa: Boolean(filtered[0].mesa),
          itemsCount: Array.isArray(filtered[0].items)
            ? filtered[0].items.length
            : 0,
        });
      }

      // A TV só mostra número, nome e status
      if (user?.role === "TV") return filtered.map(tvView);
      // Telefone e CPF só para quem atende o cliente. O código de entrega é
      // do cliente: nenhuma tela da equipe recebe.
      const showPhone = PHONE_ROLES.has(user?.role);
      // A tela de cancelar avisa se o estorno é automático ou manual
      return filtered.map((o) => {
        const refund = getRefundInfo(o);
        const { contactPhone, deliveryCode, payment, ...rest } = o;
        return {
          ...rest,
          notes: showPhone ? o.notes : withoutCpf(o.notes),
          ...(showPhone ? { contactPhone: contactPhone ?? o.user?.phone ?? null } : {}),
          user: o.user && { id: o.user.id, name: o.user.name },
          estorno: refund && { tipo: refund.tipo, provedor: refund.provedor },
        };
      });
    } catch (error) {
      console.error("[listActiveOrders] falhou", {
        message: error?.message ?? null,
        code: error?.code ?? null,
        meta: error?.meta ?? null,
      });
      throw error;
    }
  }

  async listPendingPaymentOrders() {
    return this.orderRepository.findPendingPayments();
  }

  async listOrderHistory({ clientName, dateFrom, dateTo } = {}) {
    const orders = await this.orderRepository.findAllHistory({
      clientName,
      dateFrom,
      dateTo,
    });
    // O histórico também cancela/estorna: avisa se o estorno é automático.
    return (orders ?? []).map((o) => {
      const refund = getRefundInfo(o);
      return { ...o, estorno: refund && { tipo: refund.tipo, provedor: refund.provedor } };
    });
  }

  async getSalesAnalytics({ from, to } = {}) {
    const orders = await this.orderRepository.findAllForAnalytics();
    const now = new Date();
    const todayStart = startOfDay(now);
    const monthStart = startOfMonth(now);

    // Build date range
    let rangeStart = null;
    let rangeEnd = null;
    if (from) {
      rangeStart = new Date(from);
      rangeEnd = new Date(to ?? now);
      rangeEnd.setHours(23, 59, 59, 999);
    }

    // All paid orders (unfiltered) — used for today/month sub-metrics
    const allApprovedOrders = orders.filter(
      (order) => order.paymentStatus === "APROVADO",
    );
    const allPaidOrders = allApprovedOrders.filter(
      (order) => order.status !== "CANCELADO",
    );

    // Paid orders filtered to the selected period — used for main totals
    const paidOrders = rangeStart
      ? allPaidOrders.filter((o) => {
          const d = new Date(o.createdAt);
          return d >= rangeStart && d <= rangeEnd;
        })
      : allPaidOrders;

    const filteredOrders = rangeStart
      ? orders.filter((o) => {
          const d = new Date(o.createdAt);
          return d >= rangeStart && d <= rangeEnd;
        })
      : orders;

    const refundPendingOrders = filteredOrders.filter(
      (order) =>
        order.status === "CANCELADO" &&
        order.paymentStatus === "APROVADO" &&
        !order.externalSource,
    );

    const paidToday = allPaidOrders.filter(
      (order) => new Date(order.createdAt) >= todayStart,
    );
    const paidThisMonth = allPaidOrders.filter(
      (order) => new Date(order.createdAt) >= monthStart,
    );

    // Calcula custo total de um pedido: soma costPrice * quantity de cada item
    const orderCost = (order) =>
      (order.items ?? []).reduce(
        (sum, item) =>
          sum + Number(item.costPrice ?? 0) * Number(item.quantity ?? 1),
        0,
      );

    const totalRevenue = paidOrders.reduce(
      (sum, o) => sum + Number(o.total),
      0,
    );
    const totalCost = paidOrders.reduce((sum, o) => sum + orderCost(o), 0);
    const totalExpenses = await this.expenseService.sumExpenses({
      from: rangeStart ?? undefined,
      to: rangeEnd ?? undefined,
    });

    const revenueToday = paidToday.reduce((sum, o) => sum + Number(o.total), 0);
    const costToday = paidToday.reduce((sum, o) => sum + orderCost(o), 0);
    const expensesToday = await this.expenseService.sumExpenses({
      from: todayStart,
      to: now,
    });

    const revenueThisMonth = paidThisMonth.reduce(
      (sum, o) => sum + Number(o.total),
      0,
    );
    const costThisMonth = paidThisMonth.reduce(
      (sum, o) => sum + orderCost(o),
      0,
    );
    const expensesThisMonth = await this.expenseService.sumExpenses({
      from: monthStart,
      to: now,
    });

    const averageTicket = paidOrders.length
      ? totalRevenue / paidOrders.length
      : 0;

    const statusCounts = filteredOrders.reduce((acc, order) => {
      acc[order.status] = (acc[order.status] ?? 0) + 1;
      return acc;
    }, {});

    const paymentMethodLabels = {
      CREDITO: "Crédito",
      DEBITO: "Débito",
      PIX: "Pix",
      DINHEIRO: "Dinheiro",
      MAQUININHA_TOTEM: "Maquininha do totem",
      CAIXA_SEM_INTERNET: "Caixa (totem sem internet)",
      mercado_pago: "Mercado Pago",
      nao_informado: "Não informado",
    };

    const paymentMethodMap = new Map();
    for (const order of paidOrders) {
      const method = order.paymentMethod || "nao_informado";
      const current = paymentMethodMap.get(method) ?? {
        method,
        label: paymentMethodLabels[method] ?? method,
        orders: 0,
        revenue: 0,
      };
      current.orders += 1;
      current.revenue += Number(order.total);
      paymentMethodMap.set(method, current);
    }

    const orderTypeMap = new Map([
      ["MESA", { type: "MESA", label: "Mesa", orders: 0, revenue: 0 }],
      [
        "RETIRADA",
        { type: "RETIRADA", label: "Retirada", orders: 0, revenue: 0 },
      ],
      ["ENTREGA", { type: "ENTREGA", label: "Entrega", orders: 0, revenue: 0 }],
    ]);
    for (const order of paidOrders) {
      const type = order.mesaId
        ? "MESA"
        : order.isPickup
          ? "RETIRADA"
          : "ENTREGA";
      const current = orderTypeMap.get(type);
      current.orders += 1;
      current.revenue += Number(order.total);
    }

    // Determine chart range and grouping
    const last7DaysStart = new Date(todayStart);
    last7DaysStart.setDate(last7DaysStart.getDate() - 6);
    const chartFrom = rangeStart ?? last7DaysStart;
    const chartToDate =
      rangeEnd ??
      (() => {
        const d = new Date(now);
        d.setHours(23, 59, 59, 999);
        return d;
      })();
    const diffDays = Math.ceil(
      (chartToDate - chartFrom) / (1000 * 60 * 60 * 24),
    );
    const groupByMonth = diffDays > 60;

    const salesMap = new Map();
    if (groupByMonth) {
      const cur = new Date(chartFrom.getFullYear(), chartFrom.getMonth(), 1);
      const end = new Date(
        chartToDate.getFullYear(),
        chartToDate.getMonth(),
        1,
      );
      while (cur <= end) {
        const key = `${cur.getFullYear()}-${String(cur.getMonth() + 1).padStart(2, "0")}`;
        salesMap.set(key, { revenue: 0, cost: 0, expenses: 0 });
        cur.setMonth(cur.getMonth() + 1);
      }
      for (const order of paidOrders) {
        const d = new Date(order.createdAt);
        const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
        if (salesMap.has(key)) {
          const entry = salesMap.get(key);
          entry.revenue += Number(order.total);
          entry.cost += orderCost(order);
        }
      }
    } else {
      const cur = new Date(chartFrom);
      cur.setHours(0, 0, 0, 0);
      while (cur <= chartToDate) {
        const key = cur.toISOString().slice(0, 10);
        salesMap.set(key, { revenue: 0, cost: 0, expenses: 0 });
        cur.setDate(cur.getDate() + 1);
      }
      for (const order of paidOrders) {
        const createdAt = new Date(order.createdAt);
        const key = createdAt.toISOString().slice(0, 10);
        if (salesMap.has(key)) {
          const entry = salesMap.get(key);
          entry.revenue += Number(order.total);
          entry.cost += orderCost(order);
        }
      }
    }

    const chartExpenses = await prisma.expense.findMany({
      where: {
        spentAt: {
          gte: chartFrom,
          lte: chartToDate,
        },
      },
      select: {
        amount: true,
        spentAt: true,
      },
    });

    for (const expense of chartExpenses) {
      const spentAt = new Date(expense.spentAt);
      const key = groupByMonth
        ? `${spentAt.getFullYear()}-${String(spentAt.getMonth() + 1).padStart(2, "0")}`
        : spentAt.toISOString().slice(0, 10);
      if (salesMap.has(key)) {
        salesMap.get(key).expenses += Number(expense.amount);
      }
    }

    const topProductsMap = new Map();
    for (const order of paidOrders) {
      for (const item of order.items ?? []) {
        if (item.productName) {
          topProductsMap.set(
            item.productName,
            (topProductsMap.get(item.productName) ?? 0) + Number(item.quantity),
          );
        }
      }
    }

    const topProducts = [...topProductsMap.entries()]
      .map(([name, quantity]) => ({ name, quantity }))
      .sort((a, b) => b.quantity - a.quantity)
      .slice(0, 5);

    return {
      summary: {
        totalRevenue: Number(totalRevenue.toFixed(2)),
        totalCost: Number(totalCost.toFixed(2)),
        totalExpenses: Number(totalExpenses.toFixed(2)),
        totalProfit: Number(
          (totalRevenue - totalCost - totalExpenses).toFixed(2),
        ),
        revenueToday: Number(revenueToday.toFixed(2)),
        costToday: Number(costToday.toFixed(2)),
        expensesToday: Number(expensesToday.toFixed(2)),
        profitToday: Number(
          (revenueToday - costToday - expensesToday).toFixed(2),
        ),
        revenueThisMonth: Number(revenueThisMonth.toFixed(2)),
        costThisMonth: Number(costThisMonth.toFixed(2)),
        expensesThisMonth: Number(expensesThisMonth.toFixed(2)),
        profitThisMonth: Number(
          (revenueThisMonth - costThisMonth - expensesThisMonth).toFixed(2),
        ),
        ordersCount: filteredOrders.length,
        paidOrdersCount: paidOrders.length,
        approvedOrdersCount: paidOrders.length,
        refundPendingCount: refundPendingOrders.length,
        refundPendingTotal: Number(
          refundPendingOrders
            .reduce((sum, order) => sum + Number(order.total), 0)
            .toFixed(2),
        ),
        averageTicket: Number(averageTicket.toFixed(2)),
      },
      statusCounts,
      paymentMethods: [...paymentMethodMap.values()]
        .map((item) => ({
          ...item,
          revenue: Number(item.revenue.toFixed(2)),
        }))
        .sort((a, b) => b.revenue - a.revenue),
      orderTypes: [...orderTypeMap.values()]
        .map((item) => ({
          ...item,
          revenue: Number(item.revenue.toFixed(2)),
        }))
        .filter((item) => item.orders > 0),
      dailySales: [...salesMap.entries()].map(
        ([date, { revenue, cost, expenses }]) => ({
          date,
          revenue: Number(revenue.toFixed(2)),
          cost: Number(cost.toFixed(2)),
          expenses: Number(expenses.toFixed(2)),
          profit: Number((revenue - cost - expenses).toFixed(2)),
        }),
      ),
      topProducts,
    };
  }

  async getOrderById(orderId) {
    const order = await this.orderRepository.findById(orderId);

    if (!order) {
      throw new AppError("Pedido não encontrado.", 404);
    }

    if (await this.#syncMercadoPagoTerminalOrder(order)) {
      return (await this.orderRepository.findById(orderId)) ?? order;
    }
    return order;
  }

  // Confere na API do MP a cobrança que o totem mandou para a maquininha:
  // tem que ser a mesma order, aprovada, na maquininha e no caixa do totem e
  // com o valor do pedido. Qualquer dúvida = não aprova (a reserva tenta de novo).
  async #checkTotemTerminal(order, mpToken) {
    const expected = order.externalPayload?.totemMaquininha ?? {};
    const mpOrderId = order.terminalIntentId;
    if (!isMercadoPagoOrderId(mpOrderId)) {
      return { ok: false, reason: "pedido do totem sem cobrança da maquininha" };
    }
    if (expected.mpOrderId && expected.mpOrderId !== mpOrderId) {
      return { ok: false, reason: "cobrança diferente da enviada pelo totem" };
    }
    const mpOrder = await this.#fetchMercadoPagoOrder(mpOrderId, mpToken);
    if (!mpOrder) return { ok: false, reason: "não deu para consultar a cobrança no MP" };
    if (mpOrder.status !== "processed") {
      return { ok: false, reason: `cobrança no MP está ${mpOrder.status}` };
    }
    if (mpOrder.external_reference && mpOrder.external_reference !== order.id) {
      return { ok: false, reason: "cobrança do MP é de outro pedido" };
    }

    const terminalId = String(mpOrder.config?.point?.terminal_id ?? "");
    if (
      !terminalId ||
      !expected.terminalId ||
      terminalId.toUpperCase() !== String(expected.terminalId).toUpperCase()
    ) {
      return {
        ok: false,
        reason: `pago na maquininha ${terminalId || "?"}, esperado ${expected.terminalId || "?"}`,
      };
    }

    const paid = Number(
      mpOrder.total_paid_amount ??
        mpOrder.total_amount ??
        mpOrder.transactions?.payments?.[0]?.amount,
    );
    if (Number.isFinite(paid) && toCents(paid) !== toCents(order.total)) {
      return { ok: false, reason: `valor pago R$ ${paid} diferente do pedido R$ ${order.total}` };
    }

    if (expected.mpPosId || expected.mpPosExternalId) {
      const terminals = await this.mercadoPagoPointService
        ?.listTerminals?.()
        .catch(() => null);
      const terminal = terminals?.find(
        (item) => String(item.id).toUpperCase() === terminalId.toUpperCase(),
      );
      if (terminal && !terminalInTotemPos(terminal, expected)) {
        return { ok: false, reason: `maquininha ${terminalId} não está no caixa do totem` };
      }
    }
    return { ok: true };
  }

  // A order nem sempre diz se foi débito, crédito ou Pix: aí pergunta ao
  // pagamento dela. É só para o histórico, então falhar não trava a aprovação.
  async #fetchMercadoPagoOrderPaymentType(mpOrder, mpToken) {
    const reference = mpOrder?.transactions?.payments?.[0]?.reference_id;
    if (!/^\d+$/.test(String(reference ?? ""))) return null;
    try {
      const response = await fetch(`${MP_API}/v1/payments/${reference}`, {
        headers: { Authorization: `Bearer ${mpToken}` },
        signal: AbortSignal.timeout(5000),
      });
      return response.ok ? mpPaymentType(await response.json()) : null;
    } catch (error) {
      console.warn(`[mp-order] Forma de pagamento de ${mpOrder.id}:`, error.message);
      return null;
    }
  }

  async #fetchMercadoPagoOrder(mpOrderId, mpToken) {
    if (!isMercadoPagoOrderId(mpOrderId) || !mpToken) return null;
    try {
      const response = await fetch(
        `${MP_API}/v1/orders/${encodeURIComponent(mpOrderId)}`,
        { headers: { Authorization: `Bearer ${mpToken}` } },
      );
      if (!response.ok) {
        console.warn(`[mp-order] GET ${mpOrderId}: HTTP ${response.status}`);
        return null;
      }
      return await response.json();
    } catch (error) {
      console.warn(`[mp-order] GET ${mpOrderId}:`, error.message);
      return null;
    }
  }

  // Reserva para quando o webhook do MP não chega: o totem consulta o pedido a
  // cada poucos segundos, e aqui perguntamos ao MP se a maquininha já aprovou.
  async #syncMercadoPagoTerminalOrder(order) {
    const intentId = order?.terminalIntentId;
    if (
      order?.paymentStatus !== "PENDENTE" ||
      order.status === "CANCELADO" ||
      !isMercadoPagoOrderId(intentId)
    ) {
      return false;
    }
    const now = Date.now();
    if (now - (mpOrderLastSync.get(order.id) ?? 0) < MP_ORDER_SYNC_INTERVAL_MS) {
      return false;
    }
    if (mpOrderLastSync.size > 500) mpOrderLastSync.clear();
    mpOrderLastSync.set(order.id, now);

    try {
      const mpToken = await this.paymentSettingsService.getMercadoPagoAccessToken();
      const mpOrder = await this.#fetchMercadoPagoOrder(intentId, mpToken);
      // Só aprovação ou recusa: cancelamento segue o fluxo do totem.
      if (!["processed", "failed"].includes(mpOrder?.status)) return false;
      if (mpOrder.external_reference && mpOrder.external_reference !== order.id) {
        return false;
      }
      console.log(
        `[mp-order] Pedido ${order.id}: maquininha ${mpOrder.status} sem webhook, atualizando.`,
      );
      await this.handlePaymentWebhook({
        type: "order",
        action: `order.${mpOrder.status}`,
        data: { id: mpOrder.id, external_reference: order.id, status: mpOrder.status },
      });
      return true;
    } catch (error) {
      console.warn(`[mp-order] Falha ao conferir pedido ${order.id}:`, error.message);
      return false;
    }
  }

  async assignMotoboy(orderId, motoboyId) {
    const order = await this.orderRepository.findById(orderId);
    if (!order) throw new AppError("Pedido não encontrado.", 404);
    if (order.isPickup || order.mesaId || order.comandaId) {
      throw new AppError("Só pedido de entrega tem motoboy.", 409);
    }
    if (!isExternalMotoboy(motoboyId)) {
      const [motoboy] = await prisma.$queryRaw`
        SELECT id FROM "User" WHERE id = ${motoboyId} AND role::text = 'MOTOBOY'
      `;
      if (!motoboy) throw new AppError("Motoboy não encontrado.", 422);
    }
    await this.orderRepository.assignMotoboy(orderId, motoboyId);
  }

  async confirmDelivery(orderId, code, user) {
    try {
      const order = await this.orderRepository.findById(orderId);
      if (!order) throw new AppError("Pedido não encontrado.", 404);

      if (order.paymentStatus !== "APROVADO") {
        throw new AppError(
          "Pedido precisa estar pago para confirmar a entrega.",
          409,
        );
      }

      if (
        user?.role === "MOTOBOY" &&
        order.assignedMotoboyId &&
        order.assignedMotoboyId !== user.id
      ) {
        throw new AppError("Este pedido está atribuído a outro motoboy.", 403);
      }
      if (user?.role === "PAINEL_DELIVERY" && !isDeliveryOrder(order)) {
        throw new AppError("Pedido da loja não é do Painel Delivery.", 403);
      }

      const updatedOrder = await this.orderRepository.confirmDelivery(
        orderId,
        code,
      );
      if (!updatedOrder) throw new AppError("Pedido não encontrado.", 404);
      emitOrderStatusUpdated({
        orderId: updatedOrder.id,
        userId: updatedOrder.userId,
        previousStatus: "SAIU_PARA_ENTREGA",
        status: "ENTREGUE",
      });
      return updatedOrder;
    } catch (err) {
      if (err instanceof AppError) throw err;
      if (err.message === "CODE_INVALID")
        throw new AppError("Código inválido.", 400);
      if (err.message === "STATUS_INVALID")
        throw new AppError("Pedido não está em trânsito.", 400);
      if (err.message === "IS_PICKUP")
        throw new AppError("Pedido de retirada não usa código.", 400);
      throw err;
    }
  }

  // Pedido do balcão: retirada no local, nome do cliente nas notas e pago na
  // hora (entra direto na cozinha). Quem lança fica como dono do pedido.
  // Pedido que o totem fez sem internet: o cliente já pagou no caixa com o
  // papel impresso. Chegou em até 15 min: vai para a cozinha (Preparando).
  // Mais tarde: vai direto para o histórico como entregue.
  async createOfflineTotemOrder({ offlineId, totemSlug, number, createdAt, customerName, items }) {
    const existing = await prisma.$queryRaw`
      SELECT id, status::text AS status FROM "Order"
      WHERE "externalPayload"->'offline'->>'id' = ${offlineId}
      LIMIT 1
    `;
    if (existing[0]) {
      return { id: existing[0].id, status: existing[0].status, duplicate: true };
    }

    const now = Date.now();
    let madeAt = new Date(createdAt).getTime();
    // Relógio do totem adiantado ou data inválida: usa a hora de agora.
    if (!Number.isFinite(madeAt) || madeAt > now) madeAt = now;
    const late = now - madeAt > OFFLINE_KITCHEN_WINDOW_MS;
    const status = late ? "ENTREGUE" : "PREPARANDO";
    const madeAtDate = new Date(madeAt);

    const user = await new UserRepository().create({
      name: String(customerName ?? "").trim(),
      email: null,
      phone: null,
      cpf: null,
      address: null,
      passwordHash: await bcrypt.hash(crypto.randomUUID(), 10),
      role: "CLIENTE",
    });

    const totemNumber = totemSlug.replace(/^totem/i, "");
    const order = await this.createOrder({
      userId: user.id,
      deliveryAddress: "Totem - retirada no local",
      isPickup: true,
      notes: `Pedido feito no Totem ${totemNumber} | Sem internet: senha ${number}`,
      paymentMethod: OFFLINE_TOTEM_PAYMENT_METHOD,
      deliveryFee: 0,
      items,
    });

    const offline = {
      id: offlineId,
      number,
      totem: totemSlug.toLowerCase(),
      createdAt: madeAtDate.toISOString(),
      syncedAt: new Date(now).toISOString(),
      late,
    };
    await prisma.$executeRaw`
      UPDATE "Order"
      SET status = ${status}::"OrderStatus",
          "paymentStatus" = 'APROVADO'::"PaymentStatus",
          "createdAt" = ${madeAtDate},
          "deliveredAt" = ${late ? madeAtDate : null},
          "externalPayload" = COALESCE("externalPayload", '{}'::jsonb)
            || jsonb_build_object('offline', ${JSON.stringify(offline)}::jsonb),
          "updatedAt" = NOW()
      WHERE id = ${order.id}
    `;
    await prisma.$executeRaw`
      UPDATE "Payment" SET status = 'APROVADO'::"PaymentStatus", "updatedAt" = NOW()
      WHERE "orderId" = ${order.id}
    `;

    emitPaymentUpdated({ orderId: order.id, userId: user.id, paymentStatus: "APROVADO" });
    emitOrderStatusUpdated({
      orderId: order.id,
      userId: user.id,
      previousStatus: "RECEBIDO",
      status,
      isPickup: true,
      mesaId: null,
    });

    return { id: order.id, number: order.number ?? null, status, late, duplicate: false };
  }

  async createCounterOrder({ staff, customerName, paymentMethod, items }) {
    const order = await this.createOrder({
      userId: staff.id,
      deliveryAddress: "Balcão - retirada no local",
      isPickup: true,
      notes: `Pedido no Caixa | Cliente: ${customerName}`,
      paymentMethod,
      deliveryFee: 0,
      items,
    });
    const paid = await this.markPaidByMotoboy(order.id, staff, paymentMethod);
    return { ...order, ...paid, paymentStatus: "APROVADO", paymentMethod };
  }

  async markPaidByMotoboy(orderId, user, paymentMethod) {
    const order = await this.orderRepository.findById(orderId);
    if (!order) {
      throw new AppError("Pedido não encontrado.", 404);
    }

    if (order.paymentStatus === "APROVADO") {
      return order;
    }

    if (user?.role === "MOTOBOY") {
      // Delivery não aceita dinheiro: Pix ou cartão na maquininha
      if (paymentMethod && !MANUAL_PAYMENT_METHODS.includes(paymentMethod)) {
        throw new AppError("Delivery não aceita dinheiro: Pix, crédito ou débito.", 422);
      }
      if (order.status !== "SAIU_PARA_ENTREGA") {
        throw new AppError(
          "Apenas pedidos em entrega podem ser marcados como pagos.",
          409,
        );
      }

      if (!order.assignedMotoboyId || order.assignedMotoboyId !== user.id) {
        throw new AppError(
          "Apenas o motoboy atribuído pode confirmar pagamento.",
          403,
        );
      }
    } else if (["ADMIN", "FUNCIONARIO", "ATENDENTE", "CAIXA"].includes(user?.role)) {
      if (order.status === "CANCELADO") {
        throw new AppError("Pedido cancelado não pode ser pago.", 409);
      }
    } else {
      throw new AppError("Acesso negado.", 403);
    }

    const updatedOrder = await this.orderRepository.updatePaymentStatus(
      orderId,
      "APROVADO",
      paymentMethod,
    );

    emitPaymentUpdated({
      orderId,
      userId: order.userId,
      paymentStatus: "APROVADO",
    });

    return updatedOrder;
  }

  async deleteOrder(orderId, userId) {
    const row = await this.orderRepository.findOwnerAndStatus(orderId);
    if (!row) throw new AppError("Pedido não encontrado.", 404);
    if (row.userId !== userId) throw new AppError("Acesso negado.", 403);
    if (row.status !== "CANCELADO") {
      throw new AppError(
        "Somente pedidos cancelados podem ser excluidos.",
        422,
      );
    }
    // Pago ou estornado fica guardado: é o registro do dinheiro
    if (["APROVADO", "ESTORNADO"].includes(row.paymentStatus)) {
      throw new AppError("Pedido com pagamento não pode ser excluído.", 422);
    }
    await this.orderRepository.deleteById(orderId, userId);
  }

  #isMissingColumnError(error) {
    const code = String(error?.code ?? "").toUpperCase();
    const dbCode = String(error?.meta?.code ?? "").toUpperCase();
    const message = String(error?.message ?? "").toLowerCase();

    return (
      code === "P2022" ||
      code === "42703" ||
      dbCode === "42703" ||
      message.includes("does not exist")
    );
  }

  async #getTableColumns(tx, tableName) {
    const rows = await tx.$queryRaw`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = ${tableName}
    `;

    return new Set(rows.map((row) => row.column_name));
  }

  #buildOrderDataForColumns(orderData, orderColumns) {
    const scalarEntries = Object.entries(orderData).filter(
      ([key]) => key !== "items" && key !== "payment",
    );

    const compatibleScalars = Object.fromEntries(
      scalarEntries.filter(([key]) => orderColumns.has(key)),
    );

    return {
      ...compatibleScalars,
      ...(orderData.items ? { items: orderData.items } : {}),
      ...(orderData.payment ? { payment: orderData.payment } : {}),
    };
  }

  async #normalizeItemInTransaction(tx, item) {
    const quantity = item.quantity ?? 1;
    if (!item.productId) {
      throw new AppError("Item exige productId.", 422);
    }

    const product = await tx.product.findFirst({
      where: {
        id: item.productId,
        isActive: true,
      },
      include: {
        sizes: {
          ...(item.size ? { where: { size: item.size } } : {}),
          orderBy: {
            price: "asc",
          },
          take: 1,
        },
      },
    });

    if (!product) {
      throw new AppError("Produto inválido ou inativo.", 422);
    }

    const tablePrice = product.sizes?.[0]?.price;
    if (tablePrice == null) {
      throw new AppError("Produto sem preço configurado.", 422);
    }
    // Promoção valendo agora: preço especial (só se for menor)
    const promoPrice = await findPromoPrice(tx, product.id, product.sizes[0].size);
    const basePrice =
      promoPrice != null && promoPrice < Number(tablePrice) ? promoPrice : tablePrice;

    const addonIds = [...new Set(item.addonIds ?? [])];
    let addons = [];
    let addonsCents = 0;

    if (addonIds.length > 0) {
      const addonRows = await tx.addon.findMany({
        where: {
          id: {
            in: addonIds,
          },
          isActive: true,
        },
      });

      // Complementos pagos (milk shake e açaí premium) são produtos de
      // categoria própria: o preço vem do tamanho cadastrado no admin.
      const foundAddonIds = new Set(addonRows.map((addon) => addon.id));
      const complementIds = addonIds.filter((id) => !foundAddonIds.has(id));
      const complementRows = complementIds.length
        ? await tx.product.findMany({
            where: { id: { in: complementIds }, isActive: true },
            include: { sizes: { orderBy: { price: "asc" }, take: 1 } },
          })
        : [];
      const paidComplements = complementRows.filter(
        (row) =>
          isPaidComplementCategory(row.category) &&
          row.sizes?.[0]?.price != null,
      );
      const puroComplements =
        product.id === ACAI_PURO_PRODUCT_ID
          ? complementRows.filter((row) => isIncludedAcaiComplementCategory(row.category))
          : [];
      let puroComplementPrice = ACAI_PURO_COMPLEMENT_DEFAULT_PRICE;
      if (puroComplements.length) {
        const puroAddon = await tx.addon.findUnique({
          where: { id: ACAI_PURO_COMPLEMENT_ADDON_ID },
        });
        if (puroAddon?.price != null) puroComplementPrice = Number(puroAddon.price);
      }

      if (
        addonRows.length + paidComplements.length + puroComplements.length !==
        addonIds.length
      ) {
        throw new AppError("Um ou mais adicionais são inválidos.", 422);
      }

      addons = [
        ...addonRows.map((addon) => ({
          id: addon.id,
          name: addon.name,
          price: Number(addon.price),
        })),
        ...(await Promise.all(
          paidComplements.map(async (row) => {
            const promo = await findPromoPrice(tx, row.id, row.sizes[0].size);
            const price = Number(row.sizes[0].price);
            return {
              id: row.id,
              name: row.name,
              price: promo != null && promo < price ? promo : price,
            };
          }),
        )),
        ...puroComplements.map((row) => ({
          id: row.id,
          name: row.name,
          price: puroComplementPrice,
        })),
      ];

      addonsCents = addons.reduce((sum, addon) => sum + toCents(addon.price), 0);
    }

    const unitPriceCents = toCents(basePrice) + addonsCents;
    const totalPriceCents = unitPriceCents * quantity;

    return {
      productId: item.productId,
      quantity,
      unitPriceCents,
      totalPriceCents,
      addons,
      removedIngredients: item.removedIngredients ?? null,
      notes: item.notes ?? null,
    };
  }

  async #findOrderIdByTerminalReferences(paymentData) {
    const rawCandidates = [
      paymentData?.order?.id,
      paymentData?.point_of_interaction?.transaction_data?.order_id,
      paymentData?.point_of_interaction?.transaction_data
        ?.external_resource_url,
      paymentData?.metadata?.order_id,
      paymentData?.metadata?.external_reference,
      paymentData?.additional_info?.external_reference,
    ].filter(Boolean);

    const normalizedCandidates = [
      ...new Set(
        rawCandidates.flatMap((candidate) => {
          const value = String(candidate).trim();
          if (!value) return [];

          const orderMatch = value.match(/\/v1\/orders\/([A-Z0-9]+)/i);
          return [orderMatch?.[1] ?? value];
        }),
      ),
    ];

    for (const candidate of normalizedCandidates) {
      if (!candidate || isMercadoPagoInternalReference(candidate)) continue;

      const orderByIntent =
        await this.orderRepository.findByTerminalIntentId?.(candidate);
      if (orderByIntent?.id) {
        console.log(
          "[webhook] Pedido localizado por terminalIntentId:",
          candidate,
          "->",
          orderByIntent.id,
        );
        return orderByIntent.id;
      }
    }

    return null;
  }
}
