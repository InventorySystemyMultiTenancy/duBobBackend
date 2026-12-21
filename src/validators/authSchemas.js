import { z } from "zod";

// Campo vazio ("") vira "não informado", para não cair na validação de formato.
const optionalText = (schema) =>
  z.preprocess(
    (value) =>
      typeof value === "string" && value.trim() === "" ? undefined : value,
    schema.optional().nullable(),
  );

const onlyDigits = (value) => String(value ?? "").replace(/\D/g, "");

export const loginSchema = z.object({
  identifier: z.string().min(1, "Email ou telefone obrigatório"),
  password: z.string().min(6).max(100),
});

export const registerSchema = z.object({
  name: z
    .string({ required_error: "Informe seu nome." })
    .trim()
    .min(2, "O nome precisa ter pelo menos 2 letras.")
    .max(120, "O nome pode ter no máximo 120 caracteres."),
  email: optionalText(
    z
      .string()
      .trim()
      .email("E-mail inválido. Confira se digitou certo (ex: nome@email.com)."),
  ),
  phone: optionalText(
    z
      .string()
      .trim()
      .refine(
        (value) => onlyDigits(value).length >= 10 && onlyDigits(value).length <= 13,
        "Telefone inválido. Digite com DDD, ex: (11) 99999-9999.",
      ),
  ),
  cpf: optionalText(
    z
      .string()
      .trim()
      .refine(
        (value) => onlyDigits(value).length === 11,
        "CPF inválido. O CPF precisa ter 11 números.",
      ),
  ),
  address: optionalText(
    z.string().trim().max(255, "O endereço pode ter no máximo 255 caracteres."),
  ),
  password: z
    .string({ required_error: "Informe uma senha." })
    .min(6, "A senha precisa ter pelo menos 6 caracteres.")
    .max(100, "A senha pode ter no máximo 100 caracteres."),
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
