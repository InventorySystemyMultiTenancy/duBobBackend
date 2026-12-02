import { Prisma } from "@prisma/client";
import { AppError } from "../errors/AppError.js";
import { TotemRepository } from "../repositories/TotemRepository.js";
import {
  MercadoPagoPointService,
  terminalInTotemPos,
} from "./MercadoPagoPointService.js";

function isUniqueError(err) {
  return (
    (err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === "P2002") ||
    err?.meta?.code === "23505"
  );
}

export class TotemService {
  constructor(
    totemRepository = new TotemRepository(),
    mercadoPagoPointService = new MercadoPagoPointService(),
  ) {
    this.totemRepository = totemRepository;
    this.mercadoPagoPointService = mercadoPagoPointService;
  }

  // Cria (ou reaproveita) o caixa do totem no Mercado Pago.
  async createMpPos(id) {
    const totem = await this.totemRepository.findById(id);
    if (!totem) throw new AppError("Totem não encontrado.", 404);
    if (totem.mpPosId) return totem;
    const pos = await this.mercadoPagoPointService.createPosForTotem(totem);
    return this.totemRepository.setMpPos(id, pos);
  }

  // Points da conta, marcando a que está no caixa deste totem.
  async listMpTerminals(id) {
    const totem = await this.totemRepository.findById(id);
    if (!totem) throw new AppError("Totem não encontrado.", 404);
    const terminals = await this.mercadoPagoPointService.listTerminals();
    return terminals.map((terminal) => ({
      ...terminal,
      inThisPos: terminalInTotemPos(terminal, totem),
    }));
  }

  buildSlug(number) {
    return `totem${number}`;
  }

  async create({
    name,
    number,
    terminalId,
    voiceEnabled,
    sumupOperatorId,
    stoneSerialNumber,
  }) {
    let totem;
    try {
      totem = await this.totemRepository.create({
        name,
        number,
        slug: this.buildSlug(number),
        terminalId: terminalId ?? null,
        voiceEnabled: voiceEnabled ?? false,
        sumupOperatorId: sumupOperatorId ?? null,
        stoneSerialNumber: stoneSerialNumber ?? null,
      });
    } catch (err) {
      if (isUniqueError(err)) {
        throw new AppError("Número de totem já cadastrado.", 409);
      }
      throw err;
    }

    // Todo totem nasce com um caixa no Mercado Pago. Se o MP falhar, o totem
    // fica salvo e o caixa pode ser criado depois pela tela de totens.
    try {
      return await this.createMpPos(totem.id);
    } catch (err) {
      console.warn("[Totem] Caixa do Mercado Pago não criado:", err.message);
      return { ...totem, mpPosError: err.message };
    }
  }

  async listAll() {
    return this.totemRepository.findAll();
  }

  async getPublicBySlug(slug) {
    const totem = await this.totemRepository.findBySlug(slug);
    if (!totem || !totem.isActive) {
      throw new AppError("Totem não encontrado ou inativo.", 404);
    }
    return totem;
  }

  async findByPaymentRef({ totemId, totemSlug }) {
    const totem = totemId
      ? await this.totemRepository.findById(totemId)
      : await this.totemRepository.findBySlug(totemSlug);

    if (!totem || !totem.isActive) {
      throw new AppError("Totem não encontrado ou inativo.", 404);
    }
    if (!totem.terminalId && totem.mpPosId) {
      // Maquininha vinculada ao caixa do totem no app do Mercado Pago, mas
      // ainda não salva aqui: usa a do caixa (se houver só uma) e salva.
      try {
        const inPos = (await this.mercadoPagoPointService.listTerminals()).filter(
          (terminal) => terminalInTotemPos(terminal, totem),
        );
        if (inPos.length === 1) {
          return await this.totemRepository.update(totem.id, {
            terminalId: inPos[0].id,
          });
        }
      } catch (err) {
        console.warn("[Totem] Não deu para achar a maquininha do caixa:", err.message);
      }
    }
    if (!totem.terminalId && !totem.sumupOperatorId && !totem.stoneSerialNumber) {
      throw new AppError("Totem sem maquininha configurada.", 422);
    }
    return totem;
  }

  async update(id, data) {
    const totem = await this.totemRepository.findById(id);
    if (!totem) throw new AppError("Totem não encontrado.", 404);
    const payload = { ...data };
    if (data.number) payload.slug = this.buildSlug(data.number);

    try {
      return await this.totemRepository.update(id, payload);
    } catch (err) {
      if (isUniqueError(err)) {
        throw new AppError("Número de totem já cadastrado.", 409);
      }
      throw err;
    }
  }

  async delete(id) {
    const totem = await this.totemRepository.findById(id);
    if (!totem) throw new AppError("Totem não encontrado.", 404);
    return this.totemRepository.delete(id);
  }
}
