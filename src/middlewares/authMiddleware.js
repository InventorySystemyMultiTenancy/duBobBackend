import jwt from "jsonwebtoken";
import { AppError } from "../errors/AppError.js";
import { OrderRepository } from "../repositories/OrderRepository.js";
import { prisma } from "../lib/prisma.js";

const orderRepository = new OrderRepository();

// O login da equipe não expira (tablet da cozinha, TV...). Por isso, a cada
// pedido conferimos se o usuário ainda existe com o mesmo perfil: apagar o
// usuário ou trocar o perfil dele no admin corta o acesso em até 1 minuto.
const STAFF_ROLES = new Set([
  "ADMIN",
  "FUNCIONARIO",
  "ATENDENTE",
  "COZINHA",
  "COZINHA_DELIVERY",
  "PAINEL_DELIVERY",
  "MOTOBOY",
  "TV",
  "CAIXA",
]);
const STAFF_CHECK_MS = 60 * 1000;
const staffChecks = new Map(); // id -> { role, em }

async function staffStillValid(id, role) {
  const cached = staffChecks.get(id);
  if (cached && Date.now() - cached.em < STAFF_CHECK_MS) return cached.role === role;
  try {
    const rows = await prisma.$queryRaw`
      SELECT role::text AS role FROM "User" WHERE id = ${id} LIMIT 1
    `;
    const current = rows[0]?.role ?? null;
    staffChecks.set(id, { role: current, em: Date.now() });
    return current === role;
  } catch (error) {
    // Banco fora: não derruba a equipe por isso (o resto também vai falhar)
    console.error("[auth] conferência do usuário:", error.message);
    return true;
  }
}

export const authenticateToken = async (req, _res, next) => {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader?.startsWith("Bearer ")) {
      throw new AppError("Token não fornecido.", 401);
    }

    const token = authHeader.split(" ")[1];
    const payload = jwt.verify(token, process.env.JWT_SECRET);

    if (STAFF_ROLES.has(payload.role) && !(await staffStillValid(payload.sub, payload.role))) {
      throw new AppError("Acesso encerrado. Entre de novo.", 401);
    }

    req.user = {
      id: payload.sub,
      role: payload.role,
      email: payload.email,
      canal: payload.canal ?? null,
    };

    return next();
  } catch (error) {
    if (error instanceof AppError) {
      return next(error);
    }

    return next(new AppError("Token inválido ou expirado.", 401));
  }
};

// Sessão aberta no totem só com o CPF: pode pedir, mas não vê nem muda os
// dados do cliente (histórico, preferências).
export const denyTotemSession = (req, _res, next) =>
  req.user?.canal === "totem"
    ? next(new AppError("No totem não dá para ver os seus pedidos. Entre pelo site.", 403))
    : next();

export const authorizeRoles =
  (...allowedRoles) =>
  (req, _res, next) => {
    if (!req.user?.role) {
      return next(new AppError("Usuário não autenticado.", 401));
    }

    if (!allowedRoles.includes(req.user.role)) {
      return next(new AppError("Acesso negado.", 403));
    }

    return next();
  };

export const enforceOrderOwnership = async (req, _res, next) => {
  try {
    const orderId = req.params.orderId || req.params.id;

    if (!orderId) {
      throw new AppError("orderId não informado.", 400);
    }

    if (
      req.user.role === "ADMIN" ||
      req.user.role === "COZINHA" ||
      req.user.role === "COZINHA_DELIVERY" ||
      req.user.role === "PAINEL_DELIVERY" ||
      req.user.role === "FUNCIONARIO" ||
      req.user.role === "ATENDENTE" ||
      req.user.role === "CAIXA" ||
      req.user.role === "MOTOBOY"
    ) {
      return next();
    }

    const order = await orderRepository.findByIdWithUser(orderId);

    if (!order) {
      throw new AppError("Pedido não encontrado.", 404);
    }

    if (req.user.role === "MESA") {
      if (order.mesaId !== req.user.id) {
        throw new AppError(
          "Você não tem permissão para acessar este pedido.",
          403,
        );
      }
      return next();
    }

    if (req.user.role !== "CLIENTE") {
      throw new AppError("Perfil sem permissão para acessar pedido.", 403);
    }

    if (!order.user || order.user.id !== req.user.id) {
      throw new AppError(
        "Você não tem permissão para acessar este pedido.",
        403,
      );
    }

    return next();
  } catch (error) {
    return next(error);
  }
};
