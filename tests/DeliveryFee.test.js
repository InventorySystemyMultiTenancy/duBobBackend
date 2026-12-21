import { beforeEach, describe, expect, it, vi } from "vitest";

const tx = {
  product: {
    findFirst: vi.fn(async () => ({ id: "db_milkshake_tradicional", sizes: [{ size: "MEDIA", price: 13 }] })),
    findMany: vi.fn(async () => []),
  },
  addon: { findMany: vi.fn(async () => []) },
  order: { create: vi.fn(async ({ data }) => ({ id: "order-1", ...data })) },
  $queryRaw: vi.fn(async () => []),
};

vi.mock("../src/lib/prisma.js", () => ({
  prisma: { $transaction: vi.fn(async (fn) => fn(tx)), $executeRawUnsafe: vi.fn(async () => 0) },
}));
vi.mock("../src/realtime/socketServer.js", () => ({
  emitOrderCreated: vi.fn(),
  emitOrderStatusUpdated: vi.fn(),
  emitPaymentUpdated: vi.fn(),
}));

import { OrderService } from "../src/services/OrderService.js";
import { DeliveryService } from "../src/services/DeliveryService.js";

const geocode = vi.spyOn(DeliveryService.prototype, "geocodeAddressBestEffort");

const pedido = (extra) => ({
  userId: "u1",
  items: [{ productId: "db_milkshake_tradicional", size: "MEDIA", quantity: 1 }],
  ...extra,
});
const criado = () => tx.order.create.mock.calls[0][0].data;
const ENDERECO = "Rua Paraná, 100, Cornélio Procópio";

describe("frete fixo da entrega (só Cornélio Procópio)", () => {
  beforeEach(() => {
    tx.order.create.mockClear();
    geocode.mockReset();
  });

  it("cobra R$ 8 sempre, ignorando o valor mandado pelo site", async () => {
    geocode.mockResolvedValue({ lat: -23.17, lon: -50.64 });
    await new OrderService({}, {}, {}).createOrder(
      pedido({ deliveryFee: 0, deliveryAddress: ENDERECO }),
    );
    expect(Number(criado().deliveryFee)).toBe(8);
    // Itens (13) + frete (8): é esse total que vai para a cobrança online
    expect(Number(criado().total)).toBe(21);
    expect(Number(criado().payment.create.amount)).toBe(21);
    expect(criado().deliveryLat).toBe(-23.17);
  });

  it("não recusa o pedido quando o endereço não é achado no mapa", async () => {
    geocode.mockResolvedValue(null);
    await new OrderService({}, {}, {}).createOrder(
      pedido({ deliveryAddress: ENDERECO }),
    );
    expect(Number(criado().deliveryFee)).toBe(8);
    expect(criado().deliveryLat).toBeUndefined();
  });

  it("recusa entrega sem endereço", async () => {
    await expect(
      new OrderService({}, {}, {}).createOrder(pedido({ deliveryAddress: "  " })),
    ).rejects.toThrow(/rua e o número/);
    expect(tx.order.create).not.toHaveBeenCalled();
  });

  it("retirada não paga frete", async () => {
    await new OrderService({}, {}, {}).createOrder(
      pedido({ isPickup: true, deliveryFee: 8, deliveryAddress: "Retirada no local" }),
    );
    expect(Number(criado().deliveryFee)).toBe(0);
    expect(geocode).not.toHaveBeenCalled();
  });
});
