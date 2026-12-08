import { describe, expect, it, vi } from "vitest";

vi.mock("../src/realtime/socketServer.js", () => ({
  emitOrderCreated: vi.fn(),
  emitOrderStatusUpdated: vi.fn(),
  emitPaymentUpdated: vi.fn(),
}));

const { nextOrderNumber } = await import("../src/services/OrderService.js");
const { orderNumberKind, ORDER_NUMBER_RANGES } = await import("../src/lib/orderNumber.js");

function fakeDb({ sequence }) {
  const fila = [...sequence];
  return {
    $queryRaw: vi.fn(async (strings) =>
      strings.join("?").includes("nextval") ? [{ n: fila.shift() }] : [],
    ),
  };
}

describe("faixas do número do pedido", () => {
  it("loja de 1 a 99 e delivery de 200 a 299", () => {
    expect(ORDER_NUMBER_RANGES.LOJA).toMatchObject({ min: 1, max: 99 });
    expect(ORDER_NUMBER_RANGES.DELIVERY).toMatchObject({ min: 200, max: 299 });
  });

  it("mesa, comanda, totem e balcão são da loja; site e iFood são delivery", () => {
    expect(orderNumberKind({ mesaId: "m1" })).toBe("LOJA");
    expect(orderNumberKind({ comandaId: "c1" })).toBe("LOJA");
    expect(orderNumberKind({ notes: "Pedido feito no Totem 2" })).toBe("LOJA");
    expect(orderNumberKind({ paymentMethod: "MAQUININHA_TOTEM" })).toBe("LOJA");
    expect(orderNumberKind({ notes: "Pedido no Caixa | Cliente: Ana" })).toBe("LOJA");
    expect(orderNumberKind({ notes: "Ref: casa azul", paymentMethod: "PIX" })).toBe("DELIVERY");
  });

  it("usa a sequência da faixa pedida", async () => {
    const db = fakeDb({ sequence: [5] });
    await nextOrderNumber(db, "LOJA");
    expect(db.$queryRaw.mock.calls[0]).toContain('"OrderNumberLoja_seq"');
  });
});

describe("número do pedido", () => {
  it("pega o próximo número da sequência", async () => {
    const db = fakeDb({ sequence: [7] });
    expect(await nextOrderNumber(db)).toBe(7);
  });

  it("pula número que ainda está num pedido em aberto", async () => {
    const emAberto = new Set([1, 2]);
    const fila = [1, 2, 3];
    const db = {
      $queryRaw: vi.fn(async (strings, ...valores) => {
        const sql = strings.join("?");
        if (sql.includes("nextval")) return [{ n: fila.shift() }];
        return emAberto.has(valores[0]) ? [{ "?column?": 1 }] : [];
      }),
    };
    expect(await nextOrderNumber(db)).toBe(3);
  });

  it("sem banco de verdade (testes antigos) não numera", async () => {
    expect(await nextOrderNumber({})).toBeNull();
  });
});
