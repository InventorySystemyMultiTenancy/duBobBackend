import express from "express";
import { DELIVERY_PAYMENT_NOTES, OrderService } from "./services/OrderService.js";
import cors from "cors";
import helmet from "helmet";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import crypto from "crypto";
import twilio from "twilio";
import { AuthController } from "./controllers/AuthController.js";
import { OrderController } from "./controllers/OrderController.js";
import { PaymentController } from "./controllers/PaymentController.js";
import { ProductController } from "./controllers/ProductController.js";
import { MesaController } from "./controllers/MesaController.js";
import { ComandaController } from "./controllers/ComandaController.js";
import { TotemController } from "./controllers/TotemController.js";
import { ExpenseController } from "./controllers/ExpenseController.js";
import {
  authenticateToken,
  authorizeRoles,
  denyTotemSession,
  enforceOrderOwnership,
} from "./middlewares/authMiddleware.js";
import { errorMiddleware } from "./middlewares/errorMiddleware.js";
import { prisma } from "./lib/prisma.js";
import { DeliveryService } from "./services/DeliveryService.js";
import { deliveryFreightSchema } from "./validators/orderSchemas.js";
import { emitChamarGarcom } from "./realtime/socketServer.js";
import { AppSettingRepository } from "./repositories/AppSettingRepository.js";
import { OrderRepository } from "./repositories/OrderRepository.js";
import { PaymentSettingsService } from "./services/PaymentSettingsService.js";
import { MercadoPagoPointService } from "./services/MercadoPagoPointService.js";
import { SumUpPaymentService } from "./services/SumUpPaymentService.js";
import { StonePaymentService } from "./services/StonePaymentService.js";
import { whatsappService } from "./services/WhatsappService.js";
import { ifoodService } from "./services/IfoodService.js";
import { PromotionService } from "./services/PromotionService.js";

// ── Variáveis de ambiente críticas ───────────────────────────────────────────
const REQUIRED_ENV = ["JWT_SECRET", "DATABASE_URL"];
for (const key of REQUIRED_ENV) {
  if (!process.env[key]) {
    console.error(
      `[FATAL] Variável de ambiente obrigatória não definida: ${key}`,
    );
    process.exit(1);
  }
}

// ─────────────────────────────────────────────────────────────────────────────

const app = express();
app.set("trust proxy", 1);
const authController = new AuthController();
const orderController = new OrderController();
const paymentController = new PaymentController();
const productController = new ProductController();
const mesaController = new MesaController();
const comandaController = new ComandaController();
const totemController = new TotemController();
const expenseController = new ExpenseController();
const appSettingRepository = new AppSettingRepository();
const paymentSettingsService = new PaymentSettingsService();
const mercadoPagoPointService = new MercadoPagoPointService(paymentSettingsService);
const sumUpPaymentService = new SumUpPaymentService();
// Retoma a consulta de vendas SumUp se o servidor reiniciou com pedidos aguardando.
sumUpPaymentService
  .syncAwaitingOrders()
  .then((matched) => matched !== null && sumUpPaymentService.ensurePolling())
  .catch(() => {});

const ALLOWED_ORIGINS = (process.env.CORS_ORIGIN || "http://localhost:5173")
  .split(",")
  .map((o) => o.trim());

// ── Segurança: headers HTTP ───────────────────────────────────────────────────
app.use(helmet());

app.use(
  cors({
    origin: (origin, callback) => {
      // Allow requests with no origin (e.g. mobile apps, curl, Render health checks)
      if (!origin || ALLOWED_ORIGINS.includes(origin)) {
        return callback(null, true);
      }
      callback(new Error(`CORS: origin ${origin} not allowed`));
    },
    credentials: true,
  }),
);

// Limita tamanho do body para evitar DoS por payloads gigantes
app.use(express.json({ limit: "1mb" }));

// ── Rate limiting: anti brute-force ──────────────────────────────────────────
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutos
  max: 20, // max 20 tentativas por IP por janela
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: { message: "Muitas tentativas. Tente novamente em 15 minutos." },
  },
});
// ─────────────────────────────────────────────────────────────────────────────

app.get("/health", (_req, res) => {
  return res.status(200).json({ status: "ok" });
});

// Envio manual de WhatsApp (Twilio) — somente ADMIN, para não expor a conta.
app.post(
  "/api/send-order-alert",
  authenticateToken,
  authorizeRoles("ADMIN"),
  async (req, res, next) => {
    try {
      const accountSid = process.env.TWILIO_ACCOUNT_SID;
      const authToken = process.env.TWILIO_AUTH_TOKEN;
      const fromInput =
        process.env.TWILIO_WHATSAPP_FROM || "whatsapp:+14155238886";
      const defaultTo = process.env.TWILIO_WHATSAPP_TO;

      if (!accountSid || !authToken) {
        return res.status(500).json({
          error: {
            message:
              "Defina TWILIO_ACCOUNT_SID e TWILIO_AUTH_TOKEN no arquivo .env.",
          },
        });
      }

      const toInput = (req.body?.to || defaultTo || "").trim();
      const body =
        req.body?.message?.trim() ||
        "Olá! Seu pedido da Dubob já está sendo preparado!";

      if (!toInput) {
        return res.status(400).json({
          error: {
            message:
              "Informe o destino em req.body.to ou configure TWILIO_WHATSAPP_TO no .env.",
          },
        });
      }

      const to = toInput.startsWith("whatsapp:")
        ? toInput
        : `whatsapp:${toInput}`;
      const from = fromInput.startsWith("whatsapp:")
        ? fromInput
        : `whatsapp:${fromInput}`;

      const client = twilio(accountSid, authToken);
      const message = await client.messages.create({
        from,
        to,
        body,
      });

      return res.status(200).json({
        ok: true,
        message: "Mensagem enviada com sucesso.",
        sid: message.sid,
        status: message.status,
        to,
        from,
      });
    } catch (err) {
      return next(err);
    }
  },
);

app.get(
  "/api/twilio/status/:sid",
  authenticateToken,
  authorizeRoles("ADMIN"),
  async (req, res, next) => {
    try {
      const accountSid = process.env.TWILIO_ACCOUNT_SID;
      const authToken = process.env.TWILIO_AUTH_TOKEN;
      if (!accountSid || !authToken) {
        return res.status(500).json({ error: "Twilio credentials missing" });
      }
      const client = twilio(accountSid, authToken);
      const message = await client.messages(req.params.sid).fetch();
      return res.status(200).json({
        ok: true,
        sid: message.sid,
        status: message.status,
        to: message.to,
        from: message.from,
        body: message.body,
        errorCode: message.errorCode ?? null,
        errorMessage: message.errorMessage ?? null,
        dateCreated: message.dateCreated,
        dateSent: message.dateSent,
        dateUpdated: message.dateUpdated,
      });
    } catch (err) {
      return next(err);
    }
  },
);

// Public product routes
app.get("/api/products", (req, res, next) =>
  productController.list(req, res, next),
);
app.get("/api/products/top", (req, res, next) =>
  productController.listTopSelling(req, res, next),
);
app.get("/api/products/:productId", (req, res, next) =>
  productController.getById(req, res, next),
);

// Admin product management routes
app.post(
  "/api/admin/products/image-upload-signature",
  authenticateToken,
  authorizeRoles("ADMIN"),
  (req, res, next) => productController.imageUploadSignature(req, res, next),
);
app.get(
  "/api/admin/products",
  authenticateToken,
  authorizeRoles("ADMIN"),
  (req, res, next) => productController.listAdmin(req, res, next),
);
app.post(
  "/api/admin/products",
  authenticateToken,
  authorizeRoles("ADMIN"),
  (req, res, next) => productController.create(req, res, next),
);
app.put(
  "/api/admin/products/:productId",
  authenticateToken,
  authorizeRoles("ADMIN"),
  (req, res, next) => productController.update(req, res, next),
);
app.delete(
  "/api/admin/products/:productId",
  authenticateToken,
  authorizeRoles("ADMIN"),
  (req, res, next) => productController.deactivate(req, res, next),
);
app.patch(
  "/api/admin/products/:productId/restore",
  authenticateToken,
  authorizeRoles("ADMIN"),
  (req, res, next) => productController.restore(req, res, next),
);
app.delete(
  "/api/admin/products/:productId/permanent",
  authenticateToken,
  authorizeRoles("ADMIN"),
  (req, res, next) => productController.delete(req, res, next),
);

app.post("/api/auth/register", authLimiter, (req, res, next) =>
  authController.register(req, res, next),
);

app.post("/api/auth/login", authLimiter, (req, res, next) =>
  authController.login(req, res, next),
);

app.post("/api/auth/totem/cpf", authLimiter, (req, res, next) =>
  authController.loginTotemByCpf(req, res, next),
);

// Convidado não tem senha para adivinhar, e a loja inteira (totens e celulares
// no Wi-Fi) sai pelo mesmo IP: o limite do login travaria o atendimento.
const guestLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 150,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: { message: "Muitas tentativas. Tente novamente em 15 minutos." },
  },
});
app.post("/api/auth/totem/guest", guestLimiter, (req, res, next) =>
  authController.createTotemGuest(req, res, next),
);

// PIN de saída do totem / logout da mesa — validado no servidor para não
// ficar exposto no JavaScript público do site.
const EXIT_PIN_ENV = { totem: "TOTEM_EXIT_PIN", mesa: "MESA_LOGOUT_PIN" };
const exitPinLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: { message: "Muitas tentativas. Tente novamente em 15 minutos." },
  },
});
const sha256 = (value) => crypto.createHash("sha256").update(value).digest();
app.post("/api/auth/exit-pin", exitPinLimiter, (req, res) => {
  const envKey = EXIT_PIN_ENV[req.body?.kind];
  if (!envKey) {
    return res.status(400).json({ error: { message: "Tipo de PIN inválido." } });
  }

  const expected = process.env[envKey];
  if (!expected) {
    return res.status(503).json({
      error: { message: `PIN não configurado no servidor (${envKey}).` },
    });
  }

  const pin = String(req.body?.pin ?? "");
  if (!crypto.timingSafeEqual(sha256(pin), sha256(expected))) {
    return res.status(401).json({ error: { message: "PIN incorreto." } });
  }

  return res.status(200).json({ ok: true });
});

app.post(
  "/api/auth/users",
  authenticateToken,
  authorizeRoles("ADMIN"),
  (req, res, next) => authController.createUserByAdmin(req, res, next),
);

app.get(
  "/api/orders",
  authenticateToken,
  authorizeRoles(
    "ADMIN",
    "FUNCIONARIO",
    "ATENDENTE",
    "COZINHA",
    "COZINHA_DELIVERY",
    "PAINEL_DELIVERY",
    "TV",
  ),
  (req, res, next) => orderController.listAll(req, res, next),
);

app.get(
  "/api/orders/pending-payments",
  authenticateToken,
  authorizeRoles("ADMIN", "FUNCIONARIO", "ATENDENTE", "CAIXA"),
  (req, res, next) => orderController.pendingPayments(req, res, next),
);

// Motoboy: pedidos prontos para entrega
app.get(
  "/api/motoboy/orders",
  authenticateToken,
  authorizeRoles("MOTOBOY", "ADMIN", "FUNCIONARIO"),
  (req, res, next) => orderController.motoboyOrders(req, res, next),
);

// Motoboy envia a própria posição (repassada ao cliente via socket)
app.post(
  "/api/motoboy/location",
  authenticateToken,
  authorizeRoles("MOTOBOY"),
  (req, res, next) => orderController.updateMotoboyLocation(req, res, next),
);

// Cliente consulta onde está o motoboy do seu pedido
app.get(
  "/api/orders/:orderId/motoboy-location",
  authenticateToken,
  authorizeRoles("CLIENTE", "ADMIN", "FUNCIONARIO", "ATENDENTE"),
  (req, res, next) => orderController.motoboyLocation(req, res, next),
);

// Cálculo de frete (Nominatim + OSRM)
const deliveryService = new DeliveryService();
app.post(
  "/api/delivery/calculate",
  authenticateToken,
  authorizeRoles("CLIENTE", "ADMIN"),
  async (req, res, next) => {
    try {
      const { cep, numero, cidade, rua, complemento } =
        deliveryFreightSchema.parse(req.body);
      const result = await deliveryService.calculateFreight({
        cep,
        numero,
        cidade,
        rua,
        complemento,
      });
      return res.status(200).json({ data: result });
    } catch (err) {
      return next(err);
    }
  },
);

app.get(
  "/api/admin/orders/history",
  authenticateToken,
  authorizeRoles("ADMIN", "FUNCIONARIO"),
  (req, res, next) => orderController.history(req, res, next),
);

app.get(
  "/api/admin/clients",
  authenticateToken,
  authorizeRoles("ADMIN", "FUNCIONARIO"),
  async (_req, res, next) => {
    try {
      const users = await prisma.user.findMany({
        where: { role: "CLIENTE" },
        select: { id: true, name: true },
        orderBy: { name: "asc" },
      });
      return res.status(200).json({ data: users });
    } catch (err) {
      return next(err);
    }
  },
);

app.get(
  "/api/admin/analytics",
  authenticateToken,
  authorizeRoles("ADMIN", "FUNCIONARIO"),
  (req, res, next) => orderController.analytics(req, res, next),
);

app.get(
  "/api/admin/expenses",
  authenticateToken,
  authorizeRoles("ADMIN", "FUNCIONARIO"),
  (req, res, next) => expenseController.list(req, res, next),
);

app.post(
  "/api/admin/expenses",
  authenticateToken,
  authorizeRoles("ADMIN", "FUNCIONARIO"),
  (req, res, next) => expenseController.create(req, res, next),
);

app.post(
  "/api/orders",
  authenticateToken,
  authorizeRoles("CLIENTE", "ADMIN"),
  (req, res, next) => orderController.create(req, res, next),
);

// Caixa lança o pedido do cliente no balcão e já recebe o pagamento
app.post(
  "/api/orders/balcao",
  authenticateToken,
  authorizeRoles("ADMIN", "FUNCIONARIO", "ATENDENTE", "CAIXA"),
  (req, res, next) => orderController.createCounterOrder(req, res, next),
);

app.get(
  "/api/orders/me",
  authenticateToken,
  authorizeRoles("CLIENTE"),
  denyTotemSession,
  (req, res, next) => orderController.getMyOrders(req, res, next),
);

app.get(
  "/api/orders/:orderId",
  authenticateToken,
  authorizeRoles(
    "CLIENTE",
    "ADMIN",
    "COZINHA",
    "COZINHA_DELIVERY",
    "PAINEL_DELIVERY",
    "FUNCIONARIO",
    "ATENDENTE",
    "MESA",
  ),
  enforceOrderOwnership,
  (req, res, next) => orderController.getById(req, res, next),
);

app.patch(
  "/api/orders/:orderId/cancel",
  authenticateToken,
  authorizeRoles("ADMIN", "FUNCIONARIO", "ATENDENTE", "COZINHA_DELIVERY", "PAINEL_DELIVERY"),
  (req, res, next) => orderController.cancel(req, res, next),
);

app.patch(
  "/api/orders/:orderId/assign-motoboy",
  authenticateToken,
  authorizeRoles("ADMIN", "FUNCIONARIO", "COZINHA_DELIVERY", "PAINEL_DELIVERY"),
  (req, res, next) => orderController.assignMotoboy(req, res, next),
);

app.post(
  "/api/orders/:orderId/confirm-delivery",
  authenticateToken,
  authorizeRoles(
    "ADMIN",
    "FUNCIONARIO",
    "ATENDENTE",
    "COZINHA",
    "COZINHA_DELIVERY",
    "PAINEL_DELIVERY",
    "MOTOBOY",
  ),
  (req, res, next) => orderController.confirmDelivery(req, res, next),
);

app.patch(
  "/api/orders/:orderId/mark-paid",
  authenticateToken,
  authorizeRoles("MOTOBOY", "ADMIN", "FUNCIONARIO", "ATENDENTE", "CAIXA"),
  (req, res, next) => orderController.markPaid(req, res, next),
);

app.get(
  "/api/admin/motoboys",
  authenticateToken,
  authorizeRoles("ADMIN", "FUNCIONARIO", "COZINHA_DELIVERY", "PAINEL_DELIVERY"),
  async (_req, res, next) => {
    try {
      const motoboys = await prisma.$queryRaw`
        SELECT id, name FROM "User" WHERE role::text = 'MOTOBOY' ORDER BY name ASC
      `;
      return res.status(200).json({ data: motoboys });
    } catch (err) {
      return next(err);
    }
  },
);

app.delete(
  "/api/orders/:orderId",
  authenticateToken,
  authorizeRoles("CLIENTE", "ADMIN"),
  (req, res, next) => orderController.deleteOrder(req, res, next),
);

app.patch(
  "/api/orders/:orderId/status",
  authenticateToken,
  authorizeRoles(
    "ADMIN",
    "COZINHA",
    "COZINHA_DELIVERY",
    "PAINEL_DELIVERY",
    "FUNCIONARIO",
    "ATENDENTE",
  ),
  (req, res, next) => orderController.updateStatus(req, res, next),
);

app.patch(
  "/api/orders/:orderId/payment-status",
  authenticateToken,
  authorizeRoles("ADMIN", "FUNCIONARIO", "PAINEL_DELIVERY"),
  (req, res, next) => orderController.adminUpdatePaymentStatus(req, res, next),
);

app.post("/api/payments/webhook", (req, res, next) =>
  orderController.paymentWebhook(req, res, next),
);

// Webhook da Stone (charge.paid). Só indica qual pedido consultar: o status
// vem sempre da API da Stone.
const stonePaymentService = new StonePaymentService();
stonePaymentService
  .syncAwaitingOrders()
  .then((matched) => matched !== null && stonePaymentService.ensurePolling())
  .catch(() => {});
app.post("/api/payments/stone/webhook", (req, res) => {
  res.status(200).json({ message: "OK" });
  stonePaymentService.handleWebhook(req.body).catch((err) => {
    console.error("[Stone webhook] Erro ao processar:", err.message);
  });
});

// MP IPN validation — sends GET to confirm the endpoint is alive
app.get("/api/payments/webhook", (_req, res) => {
  return res.status(200).json({ status: "ok" });
});

// Confirmação explícita após retorno do Checkout Pro
// Garante que pedidos sejam marcados como APROVADO mesmo quando o webhook
// falha por external_reference nulo (bug conhecido do MP)
app.post(
  "/api/payments/checkout-confirm",
  authenticateToken,
  authorizeRoles("CLIENTE", "ADMIN", "MESA"),
  (req, res, next) => orderController.confirmCheckoutPayment(req, res, next),
);

app.post("/api/payments/preference", authenticateToken, (req, res, next) =>
  paymentController.createPreference(req, res, next),
);

// Qual banco o checkout do delivery deve usar.
app.get("/api/payments/online-provider", authenticateToken, async (_req, res, next) => {
  try {
    const provider = await paymentSettingsService.getProvider("online");
    return res.status(200).json({ data: { provider } });
  } catch (err) {
    return next(err);
  }
});

app.post(
  "/api/payments/sumup/online",
  authenticateToken,
  authorizeRoles("CLIENTE", "ADMIN"),
  (req, res, next) => paymentController.createSumUpOnlinePayment(req, res, next),
);

app.get(
  "/api/admin/settings/totem-terminal",
  authenticateToken,
  authorizeRoles("ADMIN"),
  async (_req, res, next) => {
    try {
      const setting = await appSettingRepository.get("totem_terminal_id");
      return res.status(200).json({
        data: { terminalId: setting?.value ?? "" },
      });
    } catch (err) {
      return next(err);
    }
  },
);

app.put(
  "/api/admin/settings/totem-terminal",
  authenticateToken,
  authorizeRoles("ADMIN"),
  async (req, res, next) => {
    try {
      const terminalId = String(req.body?.terminalId ?? "").trim();
      await appSettingRepository.set("totem_terminal_id", terminalId);
      return res.status(200).json({
        message: "Maquininha do Totem atualizada.",
        data: { terminalId },
      });
    } catch (err) {
      return next(err);
    }
  },
);

// Rota simples: responde { data } ou passa o erro adiante
const jsonRoute = (handler) => async (req, res, next) => {
  try {
    return res.status(200).json({ data: await handler(req) });
  } catch (err) {
    return next(err);
  }
};

// Promoções: preço especial por tempo limitado (o pedido já cobra o preço
// promocional; o cardápio usa a lista pública para mostrar)
const promotionService = new PromotionService();

app.get(
  "/api/promotions/active",
  jsonRoute(() => promotionService.listActive()),
);

app.get(
  "/api/admin/promotions",
  authenticateToken,
  authorizeRoles("ADMIN"),
  jsonRoute(() => promotionService.list()),
);

app.post(
  "/api/admin/promotions",
  authenticateToken,
  authorizeRoles("ADMIN"),
  jsonRoute((req) => promotionService.create(req.body ?? {})),
);

app.put(
  "/api/admin/promotions/:id",
  authenticateToken,
  authorizeRoles("ADMIN"),
  jsonRoute((req) => promotionService.update(req.params.id, req.body ?? {})),
);

app.delete(
  "/api/admin/promotions/:id",
  authenticateToken,
  authorizeRoles("ADMIN"),
  jsonRoute((req) => promotionService.remove(req.params.id)),
);

// Avisos de WhatsApp do delivery (Evolution API)

app.get(
  "/api/admin/whatsapp",
  authenticateToken,
  authorizeRoles("ADMIN"),
  jsonRoute(() => whatsappService.getStatus()),
);

app.put(
  "/api/admin/whatsapp",
  authenticateToken,
  authorizeRoles("ADMIN"),
  jsonRoute((req) => whatsappService.updateConfig(req.body ?? {})),
);

app.post(
  "/api/admin/whatsapp/conectar",
  authenticateToken,
  authorizeRoles("ADMIN"),
  jsonRoute((req) =>
    whatsappService.conectar({
      webhookBaseUrl:
        process.env.PUBLIC_API_URL || `${req.protocol}://${req.get("host")}`,
    }),
  ),
);

app.post(
  "/api/admin/whatsapp/teste",
  authenticateToken,
  authorizeRoles("ADMIN"),
  jsonRoute((req) => whatsappService.enviarTeste(req.body?.telefone)),
);

// Promoções no WhatsApp: só para quem aceitou e não respondeu SAIR
app.get(
  "/api/admin/whatsapp/campanhas",
  authenticateToken,
  authorizeRoles("ADMIN"),
  jsonRoute(() => whatsappService.listarCampanhas()),
);

app.get(
  "/api/admin/whatsapp/campanhas/preview",
  authenticateToken,
  authorizeRoles("ADMIN"),
  jsonRoute((req) =>
    whatsappService.previewCampanha({ intervaloSegundos: req.query.intervalo }),
  ),
);

app.post(
  "/api/admin/whatsapp/campanhas",
  authenticateToken,
  authorizeRoles("ADMIN"),
  jsonRoute((req) => whatsappService.criarCampanha(req.body ?? {}, req.user)),
);

app.post(
  "/api/admin/whatsapp/campanhas/:id/cancelar",
  authenticateToken,
  authorizeRoles("ADMIN"),
  jsonRoute((req) => whatsappService.cancelarCampanha(req.params.id)),
);

// Cliente logado escolhe se quer receber promoções no WhatsApp
app.get(
  "/api/me/whatsapp-promo",
  authenticateToken,
  jsonRoute(async (req) => ({ aceita: await whatsappService.getPromoOptIn(req.user.id) })),
);

app.put(
  "/api/me/whatsapp-promo",
  authenticateToken,
  denyTotemSession,
  jsonRoute(async (req) => {
    await whatsappService.setPromoOptIn(req.user.id, req.body?.aceita === true);
    return { aceita: req.body?.aceita === true };
  }),
);

// Respostas dos clientes (Evolution chama aqui); o token secreto fica na URL
app.post("/api/whatsapp/webhook/:token", async (req, res) => {
  try {
    if (!(await whatsappService.validarWebhookToken(req.params.token))) {
      return res.status(404).json({ message: "Não encontrado." });
    }
    await whatsappService.receberWebhook(req.body);
  } catch (err) {
    console.error("[whatsapp] webhook:", err.message);
  }
  return res.status(200).json({ ok: true });
});

// Integração iFood: credenciais do app e status da consulta de pedidos
app.get(
  "/api/admin/ifood",
  authenticateToken,
  authorizeRoles("ADMIN"),
  jsonRoute(() => ifoodService.getStatus()),
);

app.put(
  "/api/admin/ifood",
  authenticateToken,
  authorizeRoles("ADMIN"),
  jsonRoute((req) => ifoodService.updateConfig(req.body ?? {})),
);

app.post(
  "/api/admin/ifood/testar",
  authenticateToken,
  authorizeRoles("ADMIN"),
  jsonRoute(() => ifoodService.testarConexao()),
);

// Ações da cozinha num pedido do iFood (cancelar com motivo, responder ao
// pedido de cancelamento do cliente)
const IFOOD_ORDER_ROLES = [
  "ADMIN",
  "FUNCIONARIO",
  "ATENDENTE",
  "COZINHA_DELIVERY",
  "PAINEL_DELIVERY",
];

app.get(
  "/api/ifood/orders/:orderId/motivos-cancelamento",
  authenticateToken,
  authorizeRoles(...IFOOD_ORDER_ROLES),
  jsonRoute((req) => ifoodService.motivosCancelamento(req.params.orderId)),
);

app.post(
  "/api/ifood/orders/:orderId/cancelar",
  authenticateToken,
  authorizeRoles(...IFOOD_ORDER_ROLES),
  jsonRoute((req) => ifoodService.cancelar(req.params.orderId, req.body ?? {})),
);

app.post(
  "/api/ifood/orders/:orderId/disputa",
  authenticateToken,
  authorizeRoles(...IFOOD_ORDER_ROLES),
  jsonRoute((req) => ifoodService.responderDisputa(req.params.orderId, req.body ?? {})),
);

// Painel Delivery: o pedido do site ou do iFood só vai para a cozinha
// delivery depois de aceito aqui (o pagamento fica acertado no aceite).
app.post(
  "/api/orders/:orderId/aceitar",
  authenticateToken,
  authorizeRoles("ADMIN", "FUNCIONARIO", "PAINEL_DELIVERY"),
  (req, res, next) => orderController.accept(req, res, next),
);

// Configuração de pagamento: qual banco cobra nas maquininhas
app.get(
  "/api/admin/settings/payment",
  authenticateToken,
  authorizeRoles("ADMIN"),
  async (_req, res, next) => {
    try {
      const data = await paymentSettingsService.getAdminSettings();
      return res.status(200).json({ data });
    } catch (err) {
      return next(err);
    }
  },
);

app.put(
  "/api/admin/settings/payment",
  authenticateToken,
  authorizeRoles("ADMIN"),
  async (req, res, next) => {
    try {
      const data = await paymentSettingsService.updateAdminSettings({
        terminalProvider: req.body?.terminalProvider,
        onlineProvider: req.body?.onlineProvider,
        stoneSecretKey: req.body?.stoneSecretKey,
        stoneServiceRefererName: req.body?.stoneServiceRefererName,
        stonePaymentType: req.body?.stonePaymentType,
        sumupApiKey: req.body?.sumupApiKey,
        mpAccessToken: req.body?.mpAccessToken,
        mpPublicKey: req.body?.mpPublicKey,
        mpClientId: req.body?.mpClientId,
        mpClientSecret: req.body?.mpClientSecret,
        mpPixPayerEmail: req.body?.mpPixPayerEmail,
        mpWebhookSecret: req.body?.mpWebhookSecret,
      });
      return res
        .status(200)
        .json({ message: "Configuração de pagamento salva.", data });
    } catch (err) {
      return next(err);
    }
  },
);

// Maquininhas SumUp: cada uma tem um usuário SumUp próprio (igual CompactPay)
app.get(
  "/api/admin/settings/payment/sumup/operators",
  authenticateToken,
  authorizeRoles("ADMIN"),
  async (_req, res, next) => {
    try {
      const data = await paymentSettingsService.listSumUpOperators();
      return res.status(200).json({ data });
    } catch (err) {
      return next(err);
    }
  },
);

app.post(
  "/api/admin/settings/payment/sumup/operators",
  authenticateToken,
  authorizeRoles("ADMIN"),
  async (req, res, next) => {
    try {
      const data = await paymentSettingsService.createSumUpOperator({
        name: req.body?.name,
      });
      return res.status(201).json({ message: "Maquininha criada.", data });
    } catch (err) {
      return next(err);
    }
  },
);

app.get(
  "/api/admin/settings/payment/sumup/operators/:operatorId/login",
  authenticateToken,
  authorizeRoles("ADMIN"),
  async (req, res, next) => {
    try {
      const data = await paymentSettingsService.getSumUpOperatorLogin(
        req.params.operatorId,
      );
      console.log(
        `[SumUp] Admin ${req.user.id} viu o login da maquininha ${req.params.operatorId}`,
      );
      return res.status(200).json({ data });
    } catch (err) {
      return next(err);
    }
  },
);

// Readers já conectados à conta SumUp (para vincular sem código).
app.get(
  "/api/admin/settings/payment/sumup/readers",
  authenticateToken,
  authorizeRoles("ADMIN"),
  async (_req, res, next) => {
    try {
      const data = await paymentSettingsService.listSumUpReaders();
      return res.status(200).json({ data });
    } catch (err) {
      return next(err);
    }
  },
);

app.delete(
  "/api/admin/settings/payment/sumup/readers/:readerId",
  authenticateToken,
  authorizeRoles("ADMIN"),
  async (req, res, next) => {
    try {
      await paymentSettingsService.forgetSumUpReader(req.params.readerId);
      return res.status(200).json({
        message: "Maquininha esquecida. Desconecte também no aparelho.",
      });
    } catch (err) {
      return next(err);
    }
  },
);

// Pareia o reader da maquininha para o totem/caixa enviar a cobrança a ela:
// { pairingCode } ou { readerId } de um reader já conectado à conta.
app.post(
  "/api/admin/settings/payment/sumup/operators/:operatorId/reader",
  authenticateToken,
  authorizeRoles("ADMIN"),
  async (req, res, next) => {
    try {
      const data = await paymentSettingsService.pairSumUpOperatorReader(
        req.params.operatorId,
        { pairingCode: req.body?.pairingCode, readerId: req.body?.readerId },
      );
      return res.status(200).json({ message: "Maquininha pareada.", data });
    } catch (err) {
      return next(err);
    }
  },
);

app.delete(
  "/api/admin/settings/payment/sumup/operators/:operatorId/reader",
  authenticateToken,
  authorizeRoles("ADMIN"),
  async (req, res, next) => {
    try {
      await paymentSettingsService.unpairSumUpOperatorReader(req.params.operatorId);
      return res.status(200).json({ message: "Pareamento removido." });
    } catch (err) {
      return next(err);
    }
  },
);

app.delete(
  "/api/admin/settings/payment/sumup/operators/:operatorId",
  authenticateToken,
  authorizeRoles("ADMIN"),
  async (req, res, next) => {
    try {
      await paymentSettingsService.deleteSumUpOperator(req.params.operatorId);
      return res.status(200).json({ message: "Maquininha removida." });
    } catch (err) {
      return next(err);
    }
  },
);

app.post(
  "/api/totem/payments/terminal",
  authenticateToken,
  authorizeRoles("CLIENTE", "ADMIN"),
  (req, res, next) => paymentController.createTotemTerminalPayment(req, res, next),
);

app.post(
  "/api/totem/payments/cancel",
  authenticateToken,
  authorizeRoles("CLIENTE", "ADMIN"),
  (req, res, next) => paymentController.cancelTotemTerminalPayment(req, res, next),
);

// Pedidos que o totem fez sem internet: ele manda sozinho quando a conexão
// volta (sem login; o servidor recalcula os preços pelos produtos).
const offlineOrderLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
});
app.post("/api/totem/offline-orders", offlineOrderLimiter, (req, res, next) =>
  orderController.createOfflineTotemOrder(req, res, next),
);

app.get("/api/totens/slug/:slug", (req, res, next) =>
  totemController.getPublic(req, res, next),
);

app.get(
  "/api/totens",
  authenticateToken,
  authorizeRoles("ADMIN"),
  (req, res, next) => totemController.list(req, res, next),
);
app.post(
  "/api/totens",
  authenticateToken,
  authorizeRoles("ADMIN"),
  (req, res, next) => totemController.create(req, res, next),
);
app.put(
  "/api/totens/:totemId",
  authenticateToken,
  authorizeRoles("ADMIN"),
  (req, res, next) => totemController.update(req, res, next),
);
app.delete(
  "/api/totens/:totemId",
  authenticateToken,
  authorizeRoles("ADMIN"),
  (req, res, next) => totemController.delete(req, res, next),
);
// Caixa do totem no Mercado Pago e as Points da conta (marcando a do caixa)
app.post(
  "/api/totens/:totemId/mp-caixa",
  authenticateToken,
  authorizeRoles("ADMIN"),
  (req, res, next) => totemController.createMpPos(req, res, next),
);
app.get(
  "/api/totens/:totemId/mp-maquininhas",
  authenticateToken,
  authorizeRoles("ADMIN"),
  (req, res, next) => totemController.listMpTerminals(req, res, next),
);

// Caixa "Dubob Delivery" no Mercado Pago (maquininha do motoboy)
app.get(
  "/api/admin/settings/payment/mercadopago/delivery-pos",
  authenticateToken,
  authorizeRoles("ADMIN"),
  async (_req, res, next) => {
    try {
      const data = await mercadoPagoPointService.getDeliveryPos();
      return res.status(200).json({ data });
    } catch (err) {
      return next(err);
    }
  },
);
app.post(
  "/api/admin/settings/payment/mercadopago/delivery-pos",
  authenticateToken,
  authorizeRoles("ADMIN"),
  async (_req, res, next) => {
    try {
      const data = await mercadoPagoPointService.ensureDeliveryPos();
      return res.status(200).json({ message: "Caixa do delivery pronto.", data });
    } catch (err) {
      return next(err);
    }
  },
);

// Liga à mão um pagamento do caixa do delivery a um pedido
const linkOrderService = new OrderService(
  undefined,
  undefined,
  undefined,
  undefined,
  paymentSettingsService,
  mercadoPagoPointService,
);
app.post(
  "/api/admin/settings/payment/mercadopago/delivery-pos/payments/:paymentId/link",
  authenticateToken,
  authorizeRoles("ADMIN"),
  async (req, res, next) => {
    try {
      const data = await linkOrderService.linkDeliveryPayment(
        req.params.paymentId,
        String(req.body?.orderId ?? ""),
      );
      return res.status(200).json({ data });
    } catch (err) {
      return next(err);
    }
  },
);

// Painel Delivery: pagamentos da maquininha sem pedido, com os pedidos em
// aberto de mesmo valor para confirmar qual foi pago
app.get(
  "/api/delivery-panel/payments",
  authenticateToken,
  authorizeRoles("ADMIN", "FUNCIONARIO", "PAINEL_DELIVERY"),
  async (_req, res, next) => {
    try {
      const pos = await mercadoPagoPointService.getDeliveryPos();
      if (!pos) return res.status(200).json({ data: [] });
      const data = await mercadoPagoPointService.listDeliveryPayments(1);
      const repo = new OrderRepository();
      const result = [];
      for (const payment of data?.payments ?? []) {
        if (payment.order || !["approved", "authorized"].includes(payment.status)) continue;
        const rows = await repo.findOpenOrdersByAmount(Math.round(Number(payment.amount) * 100), 1);
        result.push({
          id: payment.id,
          date: payment.date,
          amount: payment.amount,
          paymentType: payment.paymentType,
          candidatos: rows.map((row) => ({
            id: row.id,
            number: row.number,
            status: row.status,
            isPickup: row.isPickup,
            address: row.deliveryAddress,
            notes: row.notes,
            createdAt: row.createdAt,
            user: row.userName ? { name: row.userName } : null,
          })),
        });
      }
      return res.status(200).json({ data: result });
    } catch (err) {
      return next(err);
    }
  },
);
app.post(
  "/api/delivery-panel/payments/:paymentId/link",
  authenticateToken,
  authorizeRoles("ADMIN", "FUNCIONARIO", "PAINEL_DELIVERY"),
  async (req, res, next) => {
    try {
      const data = await linkOrderService.linkDeliveryPayment(
        req.params.paymentId,
        String(req.body?.orderId ?? ""),
      );
      return res.status(200).json({ data });
    } catch (err) {
      return next(err);
    }
  },
);

app.get(
  "/api/admin/settings/payment/mercadopago/delivery-pos/payments",
  authenticateToken,
  authorizeRoles("ADMIN"),
  async (req, res, next) => {
    try {
      const data = await mercadoPagoPointService.listDeliveryPayments(req.query.days);
      // Pagamento aprovado sem pedido: o motivo (da baixa automática) e os
      // pedidos em aberto com o mesmo valor, para ligar à mão
      const repo = new OrderRepository();
      for (const payment of data?.payments ?? []) {
        if (payment.order) continue;
        payment.motivo = DELIVERY_PAYMENT_NOTES.get(String(payment.id)) ?? null;
        if (["approved", "authorized"].includes(payment.status)) {
          const rows = await repo.findOpenOrdersByAmount(
            Math.round(Number(payment.amount) * 100),
            req.query.days,
          );
          payment.candidatos = rows.map((row) => ({
            id: row.id,
            number: row.number,
            status: row.status,
            paymentMethod: row.paymentMethod,
            isPickup: row.isPickup,
            address: row.deliveryAddress,
            notes: row.notes,
            createdAt: row.createdAt,
            user: row.userName ? { name: row.userName } : null,
          }));
        }
      }
      return res.status(200).json({ data });
    } catch (err) {
      return next(err);
    }
  },
);

// Maquininhas Point da conta Mercado Pago
app.get(
  "/api/admin/settings/payment/mercadopago/terminals",
  authenticateToken,
  authorizeRoles("ADMIN"),
  async (_req, res, next) => {
    try {
      const data = await mercadoPagoPointService.listTerminals();
      return res.status(200).json({ data });
    } catch (err) {
      return next(err);
    }
  },
);
app.post(
  "/api/admin/settings/payment/mercadopago/terminals/:terminalId/pdv",
  authenticateToken,
  authorizeRoles("ADMIN"),
  async (req, res, next) => {
    try {
      await mercadoPagoPointService.activatePdv(req.params.terminalId);
      return res.status(200).json({
        message: "Modo integrado ativado. Reinicie a maquininha para aplicar.",
      });
    } catch (err) {
      return next(err);
    }
  },
);

// Mesa: acesso publico por token (QR code)
app.get("/api/mesas/acesso/:token", (req, res, next) =>
  mesaController.access(req, res, next),
);

// Mesa: CRUD (admin)
app.get(
  "/api/mesas",
  authenticateToken,
  authorizeRoles("ADMIN", "FUNCIONARIO", "ATENDENTE"),
  (req, res, next) => mesaController.list(req, res, next),
);
app.get(
  "/api/mesas/open-totals",
  authenticateToken,
  authorizeRoles("ADMIN", "FUNCIONARIO", "ATENDENTE"),
  (req, res, next) => mesaController.openTotals(req, res, next),
);
app.post(
  "/api/mesas",
  authenticateToken,
  authorizeRoles("ADMIN"),
  (req, res, next) => mesaController.create(req, res, next),
);
app.put(
  "/api/mesas/:mesaId",
  authenticateToken,
  authorizeRoles("ADMIN"),
  (req, res, next) => mesaController.update(req, res, next),
);
app.delete(
  "/api/mesas/:mesaId",
  authenticateToken,
  authorizeRoles("ADMIN"),
  (req, res, next) => mesaController.delete(req, res, next),
);
app.post(
  "/api/mesas/:mesaId/regenerar-token",
  authenticateToken,
  authorizeRoles("ADMIN"),
  (req, res, next) => mesaController.regenerateToken(req, res, next),
);

// Mesa: pedidos da sessao (role MESA)
app.get(
  "/api/mesa/orders",
  authenticateToken,
  authorizeRoles("MESA"),
  (req, res, next) => mesaController.myOrders(req, res, next),
);
app.get(
  "/api/mesas/:mesaId/orders",
  authenticateToken,
  authorizeRoles("ADMIN", "FUNCIONARIO", "ATENDENTE"),
  (req, res, next) => mesaController.ordersByMesa(req, res, next),
);
app.post(
  "/api/mesa/orders",
  authenticateToken,
  authorizeRoles("MESA"),
  (req, res, next) => orderController.create(req, res, next),
);
app.post(
  "/api/mesas/:mesaId/orders",
  authenticateToken,
  authorizeRoles("ADMIN", "FUNCIONARIO", "ATENDENTE"),
  (req, res, next) => orderController.create(req, res, next),
);

// Mesa: chamar garçom via socket
app.get(
  "/api/comandas",
  authenticateToken,
  authorizeRoles("ADMIN", "FUNCIONARIO", "ATENDENTE"),
  (req, res, next) => comandaController.list(req, res, next),
);
app.get(
  "/api/comandas/open-totals",
  authenticateToken,
  authorizeRoles("ADMIN", "FUNCIONARIO", "ATENDENTE"),
  (req, res, next) => comandaController.openTotals(req, res, next),
);
app.post(
  "/api/comandas",
  authenticateToken,
  authorizeRoles("ADMIN", "FUNCIONARIO", "ATENDENTE"),
  (req, res, next) => comandaController.create(req, res, next),
);
app.put(
  "/api/comandas/:comandaId",
  authenticateToken,
  authorizeRoles("ADMIN"),
  (req, res, next) => comandaController.update(req, res, next),
);
app.delete(
  "/api/comandas/:comandaId",
  authenticateToken,
  authorizeRoles("ADMIN"),
  (req, res, next) => comandaController.delete(req, res, next),
);
app.post(
  "/api/comandas/:comandaId/regenerar-token",
  authenticateToken,
  authorizeRoles("ADMIN"),
  (req, res, next) => comandaController.regenerateToken(req, res, next),
);
app.get(
  "/api/comandas/:comandaId/orders",
  authenticateToken,
  authorizeRoles("ADMIN", "FUNCIONARIO", "ATENDENTE"),
  (req, res, next) => comandaController.ordersByComanda(req, res, next),
);
app.post(
  "/api/comandas/:comandaId/orders",
  authenticateToken,
  authorizeRoles("ADMIN", "FUNCIONARIO", "ATENDENTE"),
  (req, res, next) => orderController.create(req, res, next),
);
app.get(
  "/api/comandas/token/:token/summary",
  (req, res, next) => comandaController.summaryByToken(req, res, next),
);

const chamarGarcomLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minuto
  max: 3,
  keyGenerator: (req) => req.user?.id ?? ipKeyGenerator(req.ip),
  message: { error: { message: "Aguarde antes de chamar novamente." } },
});
app.post(
  "/api/mesas/chamar-garcom",
  authenticateToken,
  authorizeRoles("MESA"),
  chamarGarcomLimiter,
  (req, res) => {
    const { mesaNumber, mesaId } = req.body;
    emitChamarGarcom({
      mesaId: mesaId ?? req.user?.id,
      mesaNumber: mesaNumber ?? req.user?.mesaNumber,
      timestamp: new Date().toISOString(),
    });
    return res.status(200).json({ message: "Garçom chamado." });
  },
);

// Mesa: pagamento PIX (QR code no tablet)
app.post(
  "/api/mesa/payments/pix",
  authenticateToken,
  authorizeRoles("MESA", "ADMIN", "FUNCIONARIO", "ATENDENTE"),
  (req, res, next) => paymentController.createMesaPixPayment(req, res, next),
);

// Mesa: pagamento na maquininha (MP Point)
app.post(
  "/api/mesa/payments/terminal",
  authenticateToken,
  authorizeRoles("MESA", "ADMIN", "FUNCIONARIO", "ATENDENTE"),
  (req, res, next) =>
    paymentController.createMesaTerminalPayment(req, res, next),
);

app.use(errorMiddleware);

export { app };
