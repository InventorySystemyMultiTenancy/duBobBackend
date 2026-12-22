import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("mercadopago", () => ({
  MercadoPagoConfig: vi.fn(),
  Payment: vi.fn(),
  PaymentRefund: vi.fn(),
}));

vi.mock("../src/realtime/socketServer.js", () => ({
  emitOrderCreated: vi.fn(),
  emitMotoboyLocation: vi.fn(),
  emitOrderStatusUpdated: vi.fn(),
  emitPaymentUpdated: vi.fn(),
}));

import { OrderService } from "../src/services/OrderService.js";

const MP_ORDER = "ORD01KPXW3PVAVJTCF7H2JEB4GZSK";

const jsonResponse = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

const TERMINAL_TOTEM1 = "NEWLAND_N950__N950NCB801293324";
const TERMINAL_TOTEM2 = "NEWLAND_N950__N950NCB809999999";

// Order do MP como a API devolve (GET /v1/orders/{id}).
const mpOrder = (pedido, overrides = {}) => ({
  id: MP_ORDER,
  status: "processed",
  external_reference: pedido.id,
  total_amount: String(pedido.total),
  config: { point: { terminal_id: TERMINAL_TOTEM1 } },
  ...overrides,
});

const montar = (order, { terminals = [] } = {}) => {
  let current = { ...order };
  const orderRepository = {
    findById: vi.fn(async () => current),
    updatePaymentStatus: vi.fn(async (_id, paymentStatus) => {
      current = { ...current, paymentStatus };
    }),
    updateStatus: vi.fn(async (id, status) => ({ ...current, id, status })),
    mergeExternalPayload: vi.fn(async () => {}),
  };
  const paymentRepository = {
    upsertFromWebhook: vi.fn(async () => ({})),
    updateStatus: vi.fn(async () => ({})),
  };
  const paymentSettingsService = {
    getMercadoPagoAccessToken: vi.fn(async () => "token-teste"),
  };
  const mercadoPagoPointService = { listTerminals: vi.fn(async () => terminals) };
  const service = new OrderService(
    orderRepository,
    {},
    paymentRepository,
    {},
    paymentSettingsService,
    mercadoPagoPointService,
  );
  return { service, orderRepository, paymentRepository };
};

let orderSeq = 0;
const pedidoTotem = (overrides = {}) => ({
  id: `order-totem-${++orderSeq}`,
  userId: "u1",
  status: "RECEBIDO",
  paymentStatus: "PENDENTE",
  total: 21,
  terminalIntentId: MP_ORDER,
  externalSource: null,
  payment: null,
  externalPayload: {
    totemMaquininha: {
      totemId: "totem-1",
      terminalId: TERMINAL_TOTEM1,
      mpPosId: "111",
      mpOrderId: MP_ORDER,
    },
  },
  ...overrides,
});

describe("maquininha Mercado Pago Point (API de Orders)", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("aprova o pedido consultando o MP quando o webhook não chegou", async () => {
    const pedido = pedidoTotem();
    fetch.mockResolvedValue(
      jsonResponse(200, mpOrder(pedido)),
    );
    const { service, orderRepository } = montar(pedido);

    const result = await service.getOrderById(pedido.id);

    expect(fetch).toHaveBeenCalledWith(
      `https://api.mercadopago.com/v1/orders/${MP_ORDER}`,
      expect.objectContaining({ headers: { Authorization: "Bearer token-teste" } }),
    );
    expect(orderRepository.updatePaymentStatus).toHaveBeenCalledWith(pedido.id, "APROVADO");
    expect(result.paymentStatus).toBe("APROVADO");
  });

  it("grava débito, crédito ou Pix sem trocar a forma do pedido", async () => {
    const pedido = pedidoTotem();
    fetch.mockResolvedValue(
      jsonResponse(200, mpOrder(pedido, {
        transactions: { payments: [{ payment_method: { id: "debmaster", type: "debit_card" } }] },
      })),
    );
    const { service, orderRepository, paymentRepository } = montar(pedido);

    await service.getOrderById(pedido.id);

    expect(paymentRepository.upsertFromWebhook.mock.calls[0][0].payload.formaPagamento).toBe("DEBITO");
    expect(orderRepository.updatePaymentStatus).toHaveBeenCalledWith(pedido.id, "APROVADO");
  });

  it("busca a forma no pagamento quando a order não informa, e aprova mesmo se falhar", async () => {
    for (const falha of [false, true]) {
      const pedido = pedidoTotem();
      fetch.mockImplementation(async (url) => {
        if (!String(url).includes("/v1/payments/")) {
          return jsonResponse(200, mpOrder(pedido, {
            transactions: { payments: [{ reference_id: "123" }] },
          }));
        }
        if (falha) throw new Error("sem rede");
        return jsonResponse(200, { payment_type_id: "bank_transfer" });
      });
      const { service, orderRepository, paymentRepository } = montar(pedido);

      await service.getOrderById(pedido.id);

      expect(paymentRepository.upsertFromWebhook.mock.calls[0][0].payload.formaPagamento).toBe(
        falha ? undefined : "PIX",
      );
      expect(orderRepository.updatePaymentStatus).toHaveBeenCalledWith(pedido.id, "APROVADO");
    }
  });

  it("não mexe no pedido enquanto a maquininha não terminou", async () => {
    const pedido = pedidoTotem();
    fetch.mockResolvedValue(jsonResponse(200, { id: MP_ORDER, status: "at_terminal" }));
    const { service, orderRepository } = montar(pedido);

    const result = await service.getOrderById(pedido.id);

    expect(orderRepository.updatePaymentStatus).not.toHaveBeenCalled();
    expect(result.paymentStatus).toBe("PENDENTE");
  });

  it("não consulta o MP para pedido já pago", async () => {
    const { service } = montar(pedidoTotem({ paymentStatus: "APROVADO" }));
    await service.getOrderById("x");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("aviso no formato IPN (topic=order&id=ORD...) aprova pelo status do MP", async () => {
    const pedido = pedidoTotem();
    fetch.mockResolvedValue(
      jsonResponse(200, mpOrder(pedido)),
    );
    const { service, orderRepository } = montar(pedido);

    const result = await service.handlePaymentWebhook({ topic: "order", id: MP_ORDER });

    expect(result).toEqual({ orderId: pedido.id, paymentStatus: "APROVADO" });
    expect(orderRepository.updatePaymentStatus).toHaveBeenCalledWith(pedido.id, "APROVADO");
  });

  it("aviso dizendo processed não aprova se o MP diz que ainda está na maquininha", async () => {
    const pedido = pedidoTotem();
    fetch.mockResolvedValue(
      jsonResponse(200, { id: MP_ORDER, status: "at_terminal", external_reference: pedido.id }),
    );
    const { service, orderRepository } = montar(pedido);

    await service.handlePaymentWebhook({
      type: "order",
      action: "order.processed",
      data: { id: MP_ORDER, status: "processed", external_reference: pedido.id },
    });

    expect(orderRepository.updatePaymentStatus).toHaveBeenCalledWith(pedido.id, "PENDENTE");
  });

  it("não aprova pagamento feito na maquininha de outro totem", async () => {
    const pedido = pedidoTotem();
    fetch.mockResolvedValue(
      jsonResponse(200, mpOrder(pedido, { config: { point: { terminal_id: TERMINAL_TOTEM2 } } })),
    );
    const { service, orderRepository, paymentRepository } = montar(pedido);

    const result = await service.getOrderById(pedido.id);

    expect(orderRepository.updatePaymentStatus).not.toHaveBeenCalled();
    expect(paymentRepository.upsertFromWebhook).not.toHaveBeenCalled();
    expect(result.paymentStatus).toBe("PENDENTE");
  });

  it("não aprova se a maquininha não está no caixa do totem", async () => {
    const pedido = pedidoTotem();
    fetch.mockResolvedValue(jsonResponse(200, mpOrder(pedido)));
    const { service, orderRepository } = montar(pedido, {
      terminals: [{ id: TERMINAL_TOTEM1, posId: "222" }],
    });

    await service.handlePaymentWebhook({ type: "order", data: { id: MP_ORDER } });

    expect(orderRepository.updatePaymentStatus).not.toHaveBeenCalled();
  });

  it("aprova quando a maquininha está no caixa do totem", async () => {
    const pedido = pedidoTotem();
    fetch.mockResolvedValue(jsonResponse(200, mpOrder(pedido)));
    const { service, orderRepository } = montar(pedido, {
      terminals: [{ id: TERMINAL_TOTEM1, posId: "111" }],
    });

    await service.handlePaymentWebhook({ type: "order", data: { id: MP_ORDER } });

    expect(orderRepository.updatePaymentStatus).toHaveBeenCalledWith(pedido.id, "APROVADO");
  });

  it("não aprova se o valor pago é diferente do pedido", async () => {
    const pedido = pedidoTotem();
    fetch.mockResolvedValue(jsonResponse(200, mpOrder(pedido, { total_amount: "1.00" })));
    const { service, orderRepository } = montar(pedido);

    await service.handlePaymentWebhook({ type: "order", data: { id: MP_ORDER } });

    expect(orderRepository.updatePaymentStatus).not.toHaveBeenCalled();
  });

  it("não aprova aviso de outra cobrança da conta (outro totem/caixa)", async () => {
    const pedido = pedidoTotem();
    // Aviso aponta para este pedido, mas o totem mandou a cobrança MP_ORDER.
    fetch.mockResolvedValue(
      jsonResponse(200, mpOrder(pedido, { id: "ORD99OUTRA", config: { point: { terminal_id: TERMINAL_TOTEM2 } } })),
    );
    const { service, orderRepository } = montar(
      pedidoTotem({ id: pedido.id, terminalIntentId: "ORD99OUTRA" }),
    );

    await service.handlePaymentWebhook({ type: "order", data: { id: "ORD99OUTRA" } });

    expect(orderRepository.updatePaymentStatus).not.toHaveBeenCalled();
  });

  it("cancelar pedido pago na maquininha estorna a order no MP", async () => {
    const pedido = pedidoTotem({ paymentStatus: "APROVADO", status: "PREPARANDO" });
    fetch.mockResolvedValue(
      jsonResponse(201, {
        id: MP_ORDER,
        status: "refunded",
        transactions: { refunds: [{ id: "REF01ABC", status: "processing" }] },
      }),
    );
    const { service, orderRepository, paymentRepository } = montar(pedido);

    const result = await service.cancelOrder(pedido.id, { motivo: "teste" });

    expect(fetch).toHaveBeenCalledWith(
      `https://api.mercadopago.com/v1/orders/${MP_ORDER}/refund`,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer token-teste",
          "X-Idempotency-Key": `cancel-${pedido.id}`,
        },
      },
    );
    expect(paymentRepository.updateStatus).toHaveBeenCalledWith(pedido.id, "ESTORNADO");
    expect(orderRepository.updateStatus).toHaveBeenCalledWith(pedido.id, "CANCELADO");
    expect(result.estorno).toMatchObject({
      tipo: "AUTOMATICO",
      provedor: "MERCADO_PAGO_POINT",
      id: "REF01ABC",
    });
  });

  it("se o MP recusar o estorno, o pedido não é cancelado", async () => {
    const pedido = pedidoTotem({ paymentStatus: "APROVADO", status: "PREPARANDO" });
    fetch.mockResolvedValue(
      jsonResponse(400, { errors: [{ code: "refund_period_exceeded", message: "prazo excedido" }] }),
    );
    const { service, orderRepository } = montar(pedido);

    await expect(service.cancelOrder(pedido.id)).rejects.toMatchObject({
      statusCode: 502,
      message: expect.stringContaining("prazo excedido"),
    });
    expect(orderRepository.updateStatus).not.toHaveBeenCalled();
  });

  it("order já estornada pelo painel: só cancela o pedido", async () => {
    const pedido = pedidoTotem({ paymentStatus: "APROVADO", status: "PREPARANDO" });
    fetch.mockResolvedValue(jsonResponse(409, { errors: [{ code: "order_already_refunded" }] }));
    const { service, orderRepository } = montar(pedido);

    await service.cancelOrder(pedido.id);

    expect(orderRepository.updateStatus).toHaveBeenCalledWith(pedido.id, "CANCELADO");
  });
});

describe("webhook falso do Mercado Pago", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("order inexistente no MP não aprova o pedido citado no aviso", async () => {
    const pedido = pedidoTotem({ externalPayload: null });
    fetch.mockResolvedValue(jsonResponse(404, { message: "not found" }));
    const { service, orderRepository } = montar(pedido);

    const result = await service.handlePaymentWebhook({
      type: "order",
      action: "order.processed",
      data: { id: "ORDFAKE1", external_reference: pedido.id },
    });

    expect(result.ignored).toBe(true);
    expect(orderRepository.updatePaymentStatus).not.toHaveBeenCalled();
  });

  it("vale o pedido do Mercado Pago, não o número escrito no aviso", async () => {
    const pedido = pedidoTotem({ externalPayload: null });
    fetch.mockResolvedValue(jsonResponse(200, mpOrder(pedido)));
    const { service, orderRepository } = montar(pedido);

    await service.handlePaymentWebhook({
      type: "order",
      action: "order.processed",
      data: { id: MP_ORDER, external_reference: "pedido-de-outra-pessoa" },
    });

    expect(orderRepository.findById).toHaveBeenCalledWith(pedido.id);
    expect(orderRepository.findById).not.toHaveBeenCalledWith("pedido-de-outra-pessoa");
  });
});
