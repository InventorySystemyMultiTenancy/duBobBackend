import { ZodError } from "zod";
import { AppError } from "../errors/AppError.js";
import { AuthService } from "../services/AuthService.js";
import {
  loginSchema,
  registerSchema,
  totemCpfSchema,
  totemGuestSchema,
} from "../validators/authSchemas.js";

const authService = new AuthService();

export class AuthController {
  async register(req, res, next) {
    try {
      const payload = registerSchema.parse(req.body);
      const user = await authService.register(payload, null);

      return res.status(201).json({
        message: "Usuário criado com sucesso.",
        data: user,
      });
    } catch (error) {
      return this.#handleError(error, next);
    }
  }

  async createUserByAdmin(req, res, next) {
    try {
      const payload = registerSchema.parse(req.body);
      const user = await authService.register(payload, req.user);

      return res.status(201).json({
        message: "Usuário da equipe criado com sucesso.",
        data: user,
      });
    } catch (error) {
      return this.#handleError(error, next);
    }
  }

  async login(req, res, next) {
    try {
      const payload = loginSchema.parse(req.body);
      const result = await authService.login(payload);

      return res.status(200).json({
        message: "Login realizado com sucesso.",
        data: result,
      });
    } catch (error) {
      return this.#handleError(error, next);
    }
  }

  async loginTotemByCpf(req, res, next) {
    try {
      const payload = totemCpfSchema.parse(req.body);
      const result = await authService.loginTotemByCpf(payload);

      return res.status(200).json({
        message: "Cliente encontrado com sucesso.",
        data: result,
      });
    } catch (error) {
      return this.#handleError(error, next);
    }
  }

  async createTotemGuest(req, res, next) {
    try {
      const payload = totemGuestSchema.parse(req.body);
      const result = await authService.createTotemGuest(payload);

      return res.status(201).json({
        message: "Cliente temporário criado com sucesso.",
        data: result,
      });
    } catch (error) {
      return this.#handleError(error, next);
    }
  }

  #handleError(error, next) {
    if (error instanceof ZodError) {
      // Mostra o motivo real (ex: "CPF inválido...") em vez de "Payload inválido".
      const firstMessage = error.issues[0]?.message || "Dados inválidos.";
      return next(new AppError(firstMessage, 422, error.flatten()));
    }

    return next(error);
  }
}
