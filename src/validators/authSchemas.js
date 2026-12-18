import { z } from "zod";

export const loginSchema = z.object({
  identifier: z.string().min(1, "Email ou telefone obrigatório"),
  password: z.string().min(6).max(100),
});

export const registerSchema = z.object({
  name: z.string().min(2).max(120),
  email: z.string().email().optional().nullable(),
  phone: z.string().min(10).max(20).optional().nullable(),
  cpf: z.string().min(11).max(14).optional().nullable(),
  address: z.string().max(255).optional().nullable(),
  password: z.string().min(6).max(100),
  // Caixinha "Quero receber promoções no WhatsApp"
  whatsappPromo: z.boolean().optional(),
  role: z
    .enum([
      "ADMIN",
      "FUNCIONARIO",
      "ATENDENTE",
      "COZINHA",
      "COZINHA_DELIVERY",
      "PAINEL_DELIVERY",
      "MOTOBOY",
      "TV",
      "CAIXA",
      "CLIENTE",
    ])
    .optional(),
});

export const totemCpfSchema = z.object({
  cpf: z.string().min(11).max(14),
});

// Nome opcional no totem: sem nome, o pedido aparece como "Cliente" / "PEDIDO N".
export const totemGuestSchema = z.object({
  name: z.string().trim().max(120).optional().default(""),
});
