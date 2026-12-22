import { describe, expect, it } from "vitest";
import {
  mpOrderPaymentType,
  stonePaymentType,
  storedPaymentType,
  sumUpPaymentType,
} from "../src/lib/terminalPaymentType.js";

const mpOrder = (...types) => ({
  transactions: { payments: types.map((type) => ({ payment_method: { type } })) },
});

describe("forma de pagamento na maquininha", () => {
  it("Mercado Pago: débito, crédito e Pix", () => {
    expect(mpOrderPaymentType(mpOrder("debit_card"))).toBe("DEBITO");
    expect(mpOrderPaymentType(mpOrder("credit_card"))).toBe("CREDITO");
    expect(mpOrderPaymentType(mpOrder("bank_transfer"))).toBe("PIX");
  });

  it("não inventa quando não sabe ou quando há mais de uma forma", () => {
    expect(mpOrderPaymentType(mpOrder("outra"))).toBeNull();
    expect(mpOrderPaymentType(mpOrder("debit_card", "credit_card"))).toBeNull();
    expect(mpOrderPaymentType({})).toBeNull();
    expect(sumUpPaymentType({ payment_type: "POS" })).toBeNull();
    expect(stonePaymentType({ charges: [{ status: "paid", payment_method: "cash" }] })).toBeNull();
  });

  it("SumUp: process_as e Pix pelo entry_mode", () => {
    expect(sumUpPaymentType({ process_as: "DEBIT" })).toBe("DEBITO");
    expect(sumUpPaymentType({ process_as: "CREDIT" })).toBe("CREDITO");
    expect(sumUpPaymentType({ entry_mode: "qr code pix" })).toBe("PIX");
  });

  it("Stone: função do cartão, só das cobranças pagas", () => {
    const stoneOrder = {
      charges: [
        { status: "failed", metadata: { accountFundingSource: "Credit" } },
        { status: "paid", payment_method: "cash", metadata: { account_funding_source: "debit" } },
      ],
    };
    expect(stonePaymentType(stoneOrder)).toBe("DEBITO");
    expect(storedPaymentType({ provider: "STONE", payload: stoneOrder })).toBe("DEBITO");
  });

  it("lê o que foi gravado e recupera pedidos antigos pelo aviso do Mercado Pago", () => {
    const provider = "MERCADO_PAGO";
    expect(storedPaymentType({ provider, payload: { formaPagamento: "PIX" } })).toBe("PIX");
    expect(storedPaymentType({ provider, payload: { data: mpOrder("credit_card") } })).toBe("CREDITO");
    expect(storedPaymentType({ provider, payload: { resource: "1", topic: "payment" } })).toBeNull();
    expect(storedPaymentType(null)).toBeNull();
  });
});
