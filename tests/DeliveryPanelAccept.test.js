import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("../src/realtime/socketServer.js", () => ({
  emitOrderAccepted: vi.fn(),
  emitOrderCreated: vi.fn(),
  emitOrderUpdated: vi.fn(),
  emitMotoboyLocation: vi.fn(),
  emitOrderStatusUpdated: vi.fn(),
  emitPaymentUpdated: vi.fn(),
}));

vi.mock("../src/services/IfoodService.js", () => ({
  ifoodService: { confirmarPedido: vi.fn(async () => {}) },
}));

import { OrderService } from "../src/services/OrderService.js";
import { ifoodService } from "../src/services/IfoodService.js";
import { emitOrderAccepted, emitPaymentUpdated } from "../src/realtime/socketServer.js";

const pedido = (overrides = {}) => ({
  id: "order-1",
  userId: "u1",
  status: "RECEBIDO",
  paymentStatus: "PENDENTE",
  paymentMethod: "DINHEIRO",
  mesaId: null,
  comandaId: null,
  externalSource: null,
  externalPayload: null,
  ...overrides,
});

const montar = (order) => {
  const orderRepository = {
    findById: vi.fn(async () => order),
    updatePaymentStatus: vi.fn(async () => ({})),
    mergeExternalPayload: vi.fn(async () => {}),
  };
  const service = new OrderService(orderRepository, {}, {}, {}, {});
  return { service, orderRepository };
};

describe("Painel Delivery: aceitar pedido", () => {
  beforeEach(() => vi.clearAllMocks());

  it("cliente já pagou: registra a forma e libera para a cozinha", async () => {
    const { service, orderRepository } = montar(pedido());
    const result = await service.acceptOrder("order-1", {
      pagamento: "PAGO",
      formaPagamento: "PIX",
      user: { name: "Ana" },
    });
    expect(orderRepository.updatePaymentStatus).toHaveBeenCalledWith("order-1", "APROVADO", "PIX");
    expect(emitPaymentUpdated).toHaveBeenCalled();
    expect(orderRepository.mergeExternalPayload).toHaveBeenCalledWith(
      "order-1",
      expect.objectContaining({ aceite: expect.objectContaining({ por: "Ana" }) }),
    );
    expect(emitOrderAccepted).toHaveBeenCalledWith(expect.objectContaining({ orderId: "order-1" }));
    expect(result.aceito).toBe(true);
  });

  it("paga na entrega: aceita sem mexer no pagamento", async () => {
    const { service, orderRepository } = montar(pedido());
    await service.acceptOrder("order-1", { pagamento: "NA_ENTREGA" });
    expect(orderRepository.updatePaymentStatus).not.toHaveBeenCalled();
    expect(orderRepository.mergeExternalPayload).toHaveBeenCalled();
  });

  it("pago sem dizer a forma é recusado", async () => {
    const { service, orderRepository } = montar(pedido());
    await expect(service.acceptOrder("order-1", { pagamento: "PAGO" })).rejects.toThrow(
      "Escolha como o cliente pagou.",
    );
    expect(orderRepository.mergeExternalPayload).not.toHaveBeenCalled();
  });

  it("pedido do iFood é confirmado no iFood", async () => {
    const { service } = montar(pedido({ externalSource: "IFOOD", paymentStatus: "APROVADO" }));
    await service.acceptOrder("order-1", {});
    expect(ifoodService.confirmarPedido).toHaveBeenCalledWith("order-1");
  });

  it("não aceita pedido cancelado nem aceita duas vezes", async () => {
    await expect(
      montar(pedido({ status: "CANCELADO" })).service.acceptOrder("order-1", {}),
    ).rejects.toThrow("cancelado");

    const { service, orderRepository } = montar(
      pedido({ externalPayload: { aceite: { em: "2026-12-08T10:00:00Z" } } }),
    );
    await service.acceptOrder("order-1", {});
    expect(orderRepository.mergeExternalPayload).not.toHaveBeenCalled();
    expect(emitOrderAccepted).not.toHaveBeenCalled();
  });
});
