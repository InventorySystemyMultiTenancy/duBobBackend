import { z } from "zod";

const itemSchema = z
  .object({
    productId: z.string().min(1).max(255),
    size: z.enum(["PEQUENA", "MEDIA", "GRANDE", "FAMILIA"]).optional(),
    quantity: z.number().int().positive().max(20).optional(),
    addonIds: z
      .array(z.string().min(1).max(255))
      .max(20)
      .optional()
      .default([]),
    removedIngredients: z.string().trim().min(1).max(255).optional(),
    notes: z.string().max(500).optional(),
  })
  .superRefine((item, ctx) => {
    if (!item.addonIds?.length) {
      return;
    }

    const uniqueCount = new Set(item.addonIds).size;
    if (uniqueCount !== item.addonIds.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "addonIds não pode conter IDs repetidos.",
        path: ["addonIds"],
      });
    }
  });

export const createOrderSchema = z.object({
  deliveryAddress: z.string().min(1).max(255).optional(),
  isPickup: z.boolean().optional(),
  notes: z.string().max(1000).optional(),
  paymentMethod: z.string().min(2).max(50).optional(),
  deliveryFee: z.number().nonnegative().optional(),
  deliveryLat: z.number().optional(),
  deliveryLon: z.number().optional(),
  // Celular do cliente para avisos de WhatsApp (só entrega)
  contactPhone: z
    .string()
    .trim()
    .regex(/^[\d\s()+-]{10,20}$/, "Celular inválido.")
    .optional(),
  items: z.array(itemSchema).min(1).max(30),
});

// Pedido feito pelo caixa para o cliente no balcão: já sai pago.
export const COUNTER_PAYMENT_METHODS = ["DINHEIRO", "CREDITO", "DEBITO", "PIX"];

export const createCounterOrderSchema = z.object({
  customerName: z.string().trim().min(1, "Informe o nome do cliente.").max(80),
  paymentMethod: z.enum(COUNTER_PAYMENT_METHODS),
  items: z.array(itemSchema).min(1).max(30),
});

// Pedido que o totem fez sem internet (impresso e pago no caixa). O totem
// guarda e manda quando a conexão volta; offlineId evita gravar duas vezes.
export const OFFLINE_TOTEM_PAYMENT_METHOD = "CAIXA_SEM_INTERNET";

export const offlineTotemOrderSchema = z.object({
  offlineId: z.string().trim().regex(/^[\w-]{8,64}$/, "Id inválido."),
  totemSlug: z.string().trim().regex(/^totem\d+$/i, "Totem inválido."),
  number: z.string().trim().min(1).max(12),
  createdAt: z.string().trim().min(10).max(40),
  customerName: z.string().trim().max(80).optional().default(""),
  items: z.array(itemSchema).min(1).max(30),
});

export const deliveryFreightSchema = z.object({
  cep: z.string().regex(/^\d{5}-?\d{3}$/, "CEP inválido"),
  numero: z.string().min(1).max(20),
  cidade: z.string().min(2).max(100),
  rua: z.string().max(200).optional(),
  complemento: z.string().max(100).optional(),
});

export const updateOrderStatusSchema = z.object({
  status: z.enum([
    "RECEBIDO",
    "PREPARANDO",
    "PRONTO",
    "SAIU_PARA_ENTREGA",
    "ENTREGUE",
  ]),
});

export const paymentWebhookSchema = z
  .object({
    id: z.union([z.string(), z.number()]).optional(),
    type: z.string().optional(), // e.g. "payment", "point_integration_wh"
    topic: z.string().optional(), // formato legado
    resource: z.union([z.string(), z.number()]).optional(), // formato legado
    action: z.string().optional(),
    status: z.string().optional(),
    external_reference: z.string().optional(),
    metadata: z.record(z.any()).optional(),
    additional_info: z.record(z.any()).optional(),
    data: z
      .object({
        id: z.union([z.string(), z.number()]).optional(),
        payment_id: z.union([z.string(), z.number()]).optional(),
        state: z.string().optional(),
        status: z.string().optional(),
        external_reference: z.string().optional(), // nova API /v1/orders
        status_detail: z.string().optional(),
        metadata: z.record(z.any()).optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();
