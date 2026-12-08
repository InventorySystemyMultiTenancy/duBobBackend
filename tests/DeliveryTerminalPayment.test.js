import { describe, expect, it, vi } from "vitest";

const paymentGetMock = vi.fn();
vi.mock("mercadopago", () => ({
  MercadoPagoConfig: vi.fn(),
  Payment: vi.fn(() => ({ get: paymentGetMock })),
  PaymentRefund: vi.fn(),
  Preference: vi.fn(),
}));
vi.mock("../src/realtime/socketServer.js", () => ({
  emitOrderCreated: vi.fn(),
  emitOrderUpdated: vi.fn(),
  emitPaymentUpdated: vi.fn(),
  emitOrderEvent: vi.fn(),
}));

import { OrderService } from "../src/services/OrderService.js";
import { paymentIsFromPos } from "../src/services/MercadoPagoPointService.js";

const DELIVERY_POS = { posId: "123456", posExternalId: "DUBOBDELIVERY" };

const build = (candidates) => {
  const orderRepository = {
    findPendingDeliveryOrdersByAmount: vi.fn(async () => candidates),
    findPendingTerminalOrderByAmount: vi.fn(async () => null),
    findByTerminalIntentId: vi.fn(async () => null),
    findById: vi.fn(async (id) => ({ id, total: 42.5, userId: "u1" })),
    updatePaymentStatus: vi.fn(async () => ({})),
  };
  const paymentRepository = { upsertFromWebhook: vi.fn(async () => ({})) };
  const paymentSettingsService = {
    getMercadoPagoAccessToken: vi.fn(async () => "token-teste"),
  };
  const pointService = { getDeliveryPos: vi.fn(async () => DELIVERY_POS) };
  const service = new OrderService(
    orderRepository,
    {},
    paymentRepository,
    {},
    paymentSettingsService,
    pointService,
  );
  return { service, orderRepository };
};

const deliveryPayment = (extra = {}) => ({
  id: 999,
  status: "approved",
  transaction_amount: 42.5,
  payment_type_id: "debit_card",
  external_reference: null,
  pos_id: 123456,
  ...extra,
});

describe("maquininha do delivery", () => {
  it("reconhece o caixa pelo pos_id em qualquer nível", () => {
    expect(paymentIsFromPos({ pos_id: 123456 }, DELIVERY_POS)).toBe(true);
    expect(
      paymentIsFromPos({ point_of_interaction: { external_pos_id: "DUBOBDELIVERY" } }, DELIVERY_POS),
    ).toBe(true);
    expect(paymentIsFromPos({ pos_id: 777 }, DELIVERY_POS)).toBe(false);
  });

  it("dá baixa no único pedido pendente com o mesmo valor", async () => {
    paymentGetMock.mockResolvedValue(deliveryPayment());
    const { service, orderRepository } = build([{ id: "pedido-1", status: "SAIU_PARA_ENTREGA" }]);

    const result = await service.handlePaymentWebhook({ type: "payment", data: { id: "999" } });

    expect(result).toEqual({ orderId: "pedido-1", paymentStatus: "APROVADO" });
    expect(orderRepository.findPendingDeliveryOrdersByAmount).toHaveBeenCalledWith(4250);
    expect(orderRepository.updatePaymentStatus).toHaveBeenCalledWith("pedido-1", "APROVADO", "DEBITO");
  });

  it("com dois pedidos do mesmo valor, escolhe o único que saiu para entrega", async () => {
    paymentGetMock.mockResolvedValue(deliveryPayment({ payment_type_id: "credit_card" }));
    const { service, orderRepository } = build([
      { id: "pedido-1", status: "PREPARANDO" },
      { id: "pedido-2", status: "SAIU_PARA_ENTREGA" },
    ]);

    await service.handlePaymentWebhook({ type: "payment", data: { id: "999" } });

    expect(orderRepository.updatePaymentStatus).toHaveBeenCalledWith("pedido-2", "APROVADO", "CREDITO");
  });

  it("não dá baixa quando não dá para saber qual pedido é", async () => {
    paymentGetMock.mockResolvedValue(deliveryPayment());
    const { service, orderRepository } = build([
      { id: "pedido-1", status: "SAIU_PARA_ENTREGA" },
      { id: "pedido-2", status: "SAIU_PARA_ENTREGA" },
    ]);

    const result = await service.handlePaymentWebhook({ type: "payment", data: { id: "999" } });

    expect(result.ignored).toBe(true);
    expect(orderRepository.updatePaymentStatus).not.toHaveBeenCalled();
  });

  it("ignora pagamento de outro caixa", async () => {
    paymentGetMock.mockResolvedValue(deliveryPayment({ pos_id: 555 }));
    const { service, orderRepository } = build([{ id: "pedido-1", status: "SAIU_PARA_ENTREGA" }]);

    const result = await service.handlePaymentWebhook({ type: "payment", data: { id: "999" } });

    expect(result.ignored).toBe(true);
    expect(orderRepository.findPendingDeliveryOrdersByAmount).not.toHaveBeenCalled();
  });
});

describe("conferência do caixa do delivery", () => {
  it("passa pagamento aprovado sem pedido pelo caminho do aviso", async () => {
    const { OrderService } = await import("../src/services/OrderService.js");
    const service = new OrderService({}, {}, {}, {}, {}, {
      listDeliveryPayments: async () => ({
        payments: [
          { id: "111", status: "approved", order: null },
          { id: "222", status: "approved", order: { id: "x" } },
          { id: "333", status: "rejected", order: null },
        ],
      }),
    });
    const calls = [];
    service.handlePaymentWebhook = async (payload) => {
      calls.push(payload.data.id);
      return { orderId: "o1" };
    };
    await service.reconcileDeliveryPayments();
    expect(calls).toEqual(["111"]);
  });
});

describe("pagamentos de mesmo valor", () => {
  it("dois pagamentos e dois pedidos do mesmo valor: baixa nos dois", async () => {
    const { OrderService } = await import("../src/services/OrderService.js");
    const service = new OrderService(
      {
        findPendingDeliveryOrdersByAmount: async () => [
          { id: "pedido-novo", createdAt: "2026-12-08T12:10:00Z" },
          { id: "pedido-velho", createdAt: "2026-12-08T12:00:00Z" },
        ],
      },
      {},
      {},
      {},
      {},
      {
        listDeliveryPayments: async () => ({
          payments: [
            { id: "p2", status: "approved", amount: 9, date: "2026-12-08T12:30:00Z", order: null },
            { id: "p1", status: "approved", amount: 9, date: "2026-12-08T12:20:00Z", order: null },
          ],
        }),
      },
    );
    service.handlePaymentWebhook = async () => ({ orderId: null, ignored: true });
    const ligados = [];
    service.linkDeliveryPayment = async (pagamento, pedido) => ligados.push([pagamento, pedido]);
    await service.reconcileDeliveryPayments();
    expect(ligados).toEqual([
      ["p1", "pedido-velho"],
      ["p2", "pedido-novo"],
    ]);
  });
});
