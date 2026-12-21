import bcrypt from "bcryptjs";
import crypto from "crypto";
import jwt from "jsonwebtoken";
import { AppError } from "../errors/AppError.js";
import { UserRepository } from "../repositories/UserRepository.js";
import { whatsappService } from "./WhatsappService.js";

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

export class AuthService {
  constructor(userRepository = new UserRepository()) {
    this.userRepository = userRepository;
  }

  #buildClientSession(user, { totem = false } = {}) {
    // Só o cliente tem sessão com prazo (7 dias). A equipe (admin, cozinha,
    // TV, motoboy...) fica logada até clicar em "Sair".
    const options = { subject: user.id };
    if (user.role === "CLIENTE") {
      options.expiresIn = process.env.CLIENT_JWT_EXPIRES_IN || "7d";
    }
    // Entrada no totem só pelo CPF: sessão curta, só para fazer o pedido. Não
    // devolve os dados pessoais nem abre o histórico (o CPF não é senha).
    if (totem) {
      const token = jwt.sign(
        { role: user.role, email: null, canal: "totem" },
        process.env.JWT_SECRET,
        { subject: user.id, expiresIn: "1h" },
      );
      return {
        accessToken: token,
        user: { id: user.id, name: user.name, role: user.role, canal: "totem" },
      };
    }
    const token = jwt.sign(
      { role: user.role, email: user.email || null },
      process.env.JWT_SECRET,
      options,
    );

    return {
      accessToken: token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        phone: user.phone,
        cpf: user.cpf,
        address: user.address,
        role: user.role,
      },
    };
  }

  async register(
    { name, email, phone, cpf, address, password, role, whatsappPromo },
    authUser = null,
  ) {
    const normalizedCpf = cpf ? String(cpf).replace(/\D/g, "") : null;

    if (email) {
      const existingByEmail = await this.userRepository.findByEmail(email);
      if (existingByEmail)
        throw new AppError(
          "Este e-mail já tem uma conta. Use \"Entrar\" ou cadastre outro e-mail.",
          409,
        );
    }

    if (phone) {
      const existingByPhone = await this.userRepository.findByPhone(phone);
      if (existingByPhone)
        throw new AppError(
          "Este telefone já tem uma conta. Use \"Entrar\" ou cadastre outro telefone.",
          409,
        );
    }

    if (normalizedCpf) {
      const existingByCpf = await this.userRepository.findByCpf(normalizedCpf);
      if (existingByCpf)
        throw new AppError(
          "Este CPF já tem uma conta. Use \"Entrar\" com seu CPF e senha.",
          409,
        );
    }

    const requestedRole = role || "CLIENTE";

    if (STAFF_ROLES.has(requestedRole)) {
      if (!authUser)
        throw new AppError("Apenas admin pode criar contas de equipe.", 403);
      if (authUser.role !== "ADMIN")
        throw new AppError("Apenas admin pode criar contas de equipe.", 403);
    }

    if (requestedRole === "ADMIN" && authUser?.role !== "ADMIN") {
      throw new AppError("Apenas admin pode criar outro admin.", 403);
    }

    const passwordHash = await bcrypt.hash(password, 10);

    const user = await this.userRepository.create({
      name,
      email: email || null,
      phone: phone || null,
      cpf: normalizedCpf,
      address: address || null,
      passwordHash,
      role: requestedRole,
    });

    if (whatsappPromo && requestedRole === "CLIENTE") {
      await whatsappService
        .setPromoOptIn(user.id, true)
        .catch((error) => console.error("[register] aceite de promoções:", error.message));
    }

    if (requestedRole === "CLIENTE") {
      return this.#buildClientSession(user);
    }

    return { user };
  }

  async login({ identifier, password }) {
    const user = await this.userRepository.findByEmailOrPhone(identifier);

    if (!user) throw new AppError("Credenciais inválidas.", 401);

    const isValidPassword = await bcrypt.compare(password, user.passwordHash);
    if (!isValidPassword) throw new AppError("Credenciais inválidas.", 401);

    return this.#buildClientSession(user);
  }

  async loginTotemByCpf({ cpf }) {
    const normalizedCpf = String(cpf || "").replace(/\D/g, "");
    const user = await this.userRepository.findByCpf(normalizedCpf);

    if (!user) throw new AppError("CPF não cadastrado.", 404);
    if (user.role !== "CLIENTE") {
      throw new AppError("Este CPF não pertence a um cliente.", 403);
    }

    return this.#buildClientSession(user, { totem: true });
  }

  async createTotemGuest({ name } = {}) {
    const passwordHash = await bcrypt.hash(crypto.randomUUID(), 10);
    const user = await this.userRepository.create({
      // User.name é obrigatório no banco: sem nome fica vazio e as telas
      // mostram "Cliente" (ou "PEDIDO N" na TV).
      name: String(name ?? "").trim(),
      email: null,
      phone: null,
      cpf: null,
      address: null,
      passwordHash,
      role: "CLIENTE",
    });

    return this.#buildClientSession(user);
  }
}
