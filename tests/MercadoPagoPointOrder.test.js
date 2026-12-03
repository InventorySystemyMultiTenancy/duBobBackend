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

const montar = (order) => {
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
  const service = new OrderService(
    orderRepository,
    {},
    paymentRepository,
    {},
    paymentSettingsService,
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
      jsonResponse(200, { id: MP_ORDER, status: "processed", external_reference: pedido.id }),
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
      jsonResponse(200, { id: MP_ORDER, status: "processed", external_reference: pedido.id }),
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
