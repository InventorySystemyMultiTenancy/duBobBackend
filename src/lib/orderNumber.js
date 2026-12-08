import { prisma } from "./prisma.js";

// Número de exibição do pedido (o id continua único; o número é só para
// cozinha, cliente, TV, cupom e WhatsApp). Cada faixa volta ao início:
//   LOJA     (mesa, comanda, totem, balcão)        1 a 99
//   DELIVERY (site: entrega e retirada; iFood)   200 a 299
export const ORDER_NUMBER_RANGES = {
  LOJA: { sequence: '"OrderNumberLoja_seq"', min: 1, max: 99 },
  DELIVERY: { sequence: '"OrderNumberDelivery_seq"', min: 200, max: 299 },
};

// De qual faixa é o pedido
export function orderNumberKind({ mesaId, comandaId, notes, paymentMethod } = {}) {
  const text = String(notes ?? "");
  const isStore =
    Boolean(mesaId || comandaId) ||
    paymentMethod === "MAQUININHA_TOTEM" ||
    text.includes("Pedido feito no Totem") ||
    text.includes("Pedido no Caixa");
  return isStore ? "LOJA" : "DELIVERY";
}

let orderNumberReady = null;

export function ensureOrderNumberReady() {
  orderNumberReady ??= (async () => {
    await prisma.$executeRawUnsafe(
      `ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "number" INTEGER`,
    );
    for (const { sequence, min, max } of Object.values(ORDER_NUMBER_RANGES)) {
      await prisma.$executeRawUnsafe(
        `CREATE SEQUENCE IF NOT EXISTS ${sequence} MINVALUE ${min} MAXVALUE ${max} START ${min} CYCLE`,
      );
    }
    return true;
  })().catch((error) => {
    orderNumberReady = null;
    console.warn("[createOrder] número do pedido indisponível:", error.message);
    return false;
  });
  return orderNumberReady;
}

// Próximo número da faixa (atômico: dois pedidos ao mesmo tempo nunca pegam
// o mesmo). Pula número que ainda está num pedido em aberto.
export async function nextOrderNumber(client, kind = "DELIVERY") {
  if (typeof client?.$queryRaw !== "function") return null;
  const range = ORDER_NUMBER_RANGES[kind] ?? ORDER_NUMBER_RANGES.DELIVERY;
  const size = range.max - range.min + 1;
  let numero = null;
  for (let tentativa = 0; tentativa < size; tentativa += 1) {
    const [row] = await client.$queryRaw`SELECT nextval(${range.sequence}::regclass)::int AS n`;
    numero = row?.n ?? null;
    if (numero == null) return null;
    const emUso = await client.$queryRaw`
      SELECT 1 FROM "Order"
      WHERE "number" = ${numero}
        AND status::text NOT IN ('ENTREGUE', 'CANCELADO')
      LIMIT 1
    `;
    if (!emUso.length) return numero;
  }
  return numero;
}
