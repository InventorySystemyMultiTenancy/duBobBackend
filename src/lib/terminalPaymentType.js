// Como o cliente pagou na maquininha: "CREDITO", "DEBITO", "PIX" ou null
// (não informado). Fica separado de Order.paymentMethod, que continua
// "MAQUININHA_TOTEM" porque é por ele que o pedido é reconhecido como do totem.
export const MP_PAYMENT_TYPE_METHOD = {
  credit_card: "CREDITO",
  debit_card: "DEBITO",
  prepaid_card: "DEBITO",
  bank_transfer: "PIX",
  account_money: "PIX",
};

const text = (value) => String(value ?? "").trim().toLowerCase();

// Um valor só; com formas diferentes no mesmo pedido não dá para dizer uma.
const single = (types) => {
  const found = new Set(types);
  return found.size === 1 ? [...found][0] : null;
};

// Resposta de GET /v1/payments/{id} do Mercado Pago
export const mpPaymentType = (payment) =>
  MP_PAYMENT_TYPE_METHOD[text(payment?.payment_type_id)] ??
  (text(payment?.payment_method_id) === "pix" ? "PIX" : null);

// Resposta de GET /v1/orders/{id} do Mercado Pago (ou o "data" do aviso)
export const mpOrderPaymentType = (mpOrder) =>
  single(
    (mpOrder?.transactions?.payments ?? []).map((payment) =>
      mpPaymentType({
        payment_type_id: payment?.payment_method?.type,
        payment_method_id: payment?.payment_method?.id,
      }),
    ),
  );

const fromCardWord = (value) => {
  const word = text(value);
  if (word.includes("pix")) return "PIX";
  if (word.includes("debit") || word.includes("prepaid")) return "DEBITO";
  if (word.includes("credit")) return "CREDITO";
  return null;
};

// Venda da SumUp. "process_as" só vem na consulta da venda, não na lista.
export const sumUpPaymentType = (transaction) =>
  text(transaction?.entry_mode).includes("pix")
    ? "PIX"
    : fromCardWord(transaction?.process_as);

// Pedido da Stone: a função do cartão vem nos dados de cada cobrança paga
export const stonePaymentType = (stoneOrder) =>
  single(
    (stoneOrder?.charges ?? [])
      .filter((charge) => text(charge?.status) === "paid")
      .map((charge) => {
        if (text(charge.payment_method) === "pix") return "PIX";
        return (
          fromCardWord(charge.metadata?.accountFundingSource) ??
          fromCardWord(charge.metadata?.account_funding_source) ??
          fromCardWord(charge.last_transaction?.funding_source) ??
          fromCardWord(charge.last_transaction?.transaction_type) ??
          fromCardWord(charge.payment_method)
        );
      }),
  );

const KNOWN = new Set(["CREDITO", "DEBITO", "PIX"]);

// Lê do pagamento gravado. Nos pedidos antigos, sem "formaPagamento", tenta
// achar a forma nos dados que a operadora mandou na época.
export const storedPaymentType = (payment) => {
  let payload = payment?.payload;
  if (typeof payload === "string") {
    try {
      payload = JSON.parse(payload);
    } catch {
      return null;
    }
  }
  if (!payload || typeof payload !== "object") return null;
  if (KNOWN.has(payload.formaPagamento)) return payload.formaPagamento;
  if (payment.provider === "STONE") return stonePaymentType(payload);
  if (payment.provider === "SUMUP") return sumUpPaymentType(payload);
  return (
    mpOrderPaymentType(payload.data) ??
    mpPaymentType(payload) ??
    mpPaymentType({ payment_type_id: payload.paymentType })
  );
};
