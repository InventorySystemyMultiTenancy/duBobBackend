import { beforeEach, describe, expect, it, vi } from "vitest";

const { client, prisma } = vi.hoisted(() => ({
  client: { pollEvents: vi.fn(), acknowledge: vi.fn(), confirm: vi.fn() },
  prisma: { $queryRaw: vi.fn(), $executeRaw: vi.fn() },
}));
vi.mock("../src/services/IfoodClient.js", () => ({
  IfoodClient: vi.fn(function IfoodClient() {
    return client;
  }),
}));
vi.mock("../src/lib/prisma.js", () => ({ prisma }));
vi.mock("../src/realtime/socketServer.js", () => ({
  emitOrderAccepted: vi.fn(),
  emitOrderCreated: vi.fn(),
  emitOrderStatusUpdated: vi.fn(),
  emitOrderUpdated: vi.fn(),
  emitPaymentUpdated: vi.fn(),
}));

import { IfoodService } from "../src/services/IfoodService.js";

const montar = () => {
  // "ifood_auto_confirmar" ligado de antes não vale mais
  const valores = { ifood_ativo: "true", ifood_client_id: "id", ifood_auto_confirmar: "true" };
  const settings = { get: vi.fn(async (key) => ({ value: valores[key] ?? null })) };
  const orderRepository = { updateStatus: vi.fn() };
  const service = new IfoodService(settings, orderRepository);
  service.importarPedido = vi.fn();
  service.agendar = vi.fn();
  return { service, orderRepository };
};

describe("iFood: só o Painel Delivery aceita", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("IFOOD_CLIENT_SECRET", "segredo-teste");
    prisma.$queryRaw.mockResolvedValue([
      { id: "o1", userId: "u", status: "RECEBIDO", externalId: "if1", externalPayload: {} },
    ]);
  });

  it("pedido novo entra no painel sem confirmar no iFood", async () => {
    client.pollEvents.mockResolvedValue([{ id: "e1", code: "PLC", orderId: "if1" }]);
    const { service } = montar();
    await service.consultar();
    expect(service.importarPedido).toHaveBeenCalledWith(client, "if1");
    expect(client.confirm).not.toHaveBeenCalled();
    expect(client.acknowledge).toHaveBeenCalledWith(["e1"]);
  });

  it("confirmado fora do painel não vai para o preparo sozinho", async () => {
    client.pollEvents.mockResolvedValue([{ id: "e2", code: "CFM", orderId: "if1" }]);
    const { service, orderRepository } = montar();
    await service.consultar();
    expect(orderRepository.updateStatus).not.toHaveBeenCalled();
    const patch = prisma.$executeRaw.mock.calls[0][1];
    expect(JSON.parse(patch)).toEqual({ confirmado: true });
  });

  it("aceitar no painel confirma no iFood, uma vez só", async () => {
    const { service } = montar();
    await service.confirmarPedido("o1");
    expect(client.confirm).toHaveBeenCalledWith("if1");

    client.confirm.mockClear();
    prisma.$queryRaw.mockResolvedValue([
      { id: "o1", status: "RECEBIDO", externalId: "if1", externalPayload: { confirmado: true } },
    ]);
    await service.confirmarPedido("o1");
    expect(client.confirm).not.toHaveBeenCalled();
  });
});
