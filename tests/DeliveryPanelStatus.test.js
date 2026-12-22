import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("../src/realtime/socketServer.js", () => ({
  emitOrderAccepted: vi.fn(),
  emitOrderCreated: vi.fn(),
  emitOrderUpdated: vi.fn(),
  emitMotoboyLocation: vi.fn(),
  emitOrderStatusUpdated: vi.fn(),
  emitPaymentUpdated: vi.fn(),
}));

import { OrderService } from "../src/services/OrderService.js";

const PAINEL = { id: "p1", role: "PAINEL_DELIVERY" };
const pedido = (overrides = {}) => ({
  id: "order-1",
  userId: "u1",
  status: "PREPARANDO",
  paymentStatus: "APROVADO",
  paymentMethod: "PRESENCIAL",
  notes: "",
  isPickup: false,
  mesaId: null,
  comandaId: null,
  externalSource: null,
  externalPayload: { aceite: { em: "2026-12-22T10:00:00Z" } },
  ...overrides,
});

const montar = (order) => {
  const orderRepository = {
    findById: vi.fn(async () => order),
    findAllActive: vi.fn(async () => [order]),
    updateStatus: vi.fn(async (id, status) => ({ ...order, id, status })),
    confirmDelivery: vi.fn(async () => ({ ...order, status: "ENTREGUE" })),
  };
  return { service: new OrderService(orderRepository, {}, {}, {}, {}), orderRepository };
};

describe("Painel Delivery: cuida do pedido inteiro", () => {
  beforeEach(() => vi.clearAllMocks());

  it("marca pronto o pedido de entrega", async () => {
    const { service, orderRepository } = montar(pedido());
    await service.updateOrderStatus("order-1", "PRONTO", PAINEL);
    expect(orderRepository.updateStatus).toHaveBeenCalledWith("order-1", "PRONTO", null);
  });

  it("retirada pronta vai direto para a espera do cliente", async () => {
    const { service, orderRepository } = montar(pedido({ isPickup: true }));
    await service.updateOrderStatus("order-1", "SAIU_PARA_ENTREGA", PAINEL);
    expect(orderRepository.updateStatus).toHaveBeenCalledWith("order-1", "SAIU_PARA_ENTREGA", null);
  });

  it("não mexe em pedido da loja", async () => {
    const loja = pedido({ mesaId: "m1" });
    const { service, orderRepository } = montar(loja);
    await expect(service.updateOrderStatus("order-1", "PRONTO", PAINEL)).rejects.toThrow("loja");
    await expect(service.confirmDelivery("order-1", "1234", PAINEL)).rejects.toThrow("loja");
    expect(orderRepository.updateStatus).not.toHaveBeenCalled();
    expect(orderRepository.confirmDelivery).not.toHaveBeenCalled();
  });

  it("não pula o aceite nem o código do cliente", async () => {
    await expect(
      montar(pedido({ status: "RECEBIDO", externalPayload: null })).service.updateOrderStatus(
        "order-1",
        "PREPARANDO",
        PAINEL,
      ),
    ).rejects.toThrow("Aceite o pedido");
    await expect(
      montar(
        pedido({ status: "SAIU_PARA_ENTREGA", assignedMotoboyId: "moto-1" }),
      ).service.updateOrderStatus("order-1", "ENTREGUE", PAINEL),
    ).rejects.toThrow("código do cliente");
  });

  it("confirma a entrega com o código", async () => {
    const { service, orderRepository } = montar(pedido({ status: "SAIU_PARA_ENTREGA" }));
    await service.confirmDelivery("order-1", "1234", PAINEL);
    expect(orderRepository.confirmDelivery).toHaveBeenCalledWith("order-1", "1234");
  });
});

describe("TV: sabe se o iFood é retirada no balcão, sem receber dados do cliente", () => {
  it.each([
    ["Pedido iFood #12 | Cliente: Ana | Tel: 43999 | Retirada no balcão", true],
    ["Pedido iFood #12 | Cliente: Ana | Tel: 43999 | Entrega iFood", false],
  ])("%s", async (notes, retirada) => {
    const { service } = montar(pedido({ notes, isPickup: true, externalSource: "IFOOD", items: [] }));
    const [visto] = await service.listActiveOrders({ role: "TV" });
    expect(visto.notes.includes("Retirada no balcão")).toBe(retirada);
    expect(visto.notes).not.toContain("43999");
  });
});
