import { AppError } from "../errors/AppError.js";
import { AppSettingRepository } from "../repositories/AppSettingRepository.js";
import { PaymentSettingsService } from "./PaymentSettingsService.js";
import { STORE_LAT, STORE_LON } from "./DeliveryService.js";

const MP_API = "https://api.mercadopago.com";

// Loja do Dubob no Mercado Pago. Guardada com o user_id da conta: se o Access
// Token mudar para outra conta, a loja é criada de novo nela.
const MP_STORE_KEY = "mp_point_store";
const STORE_EXTERNAL_ID = "DUBOBLOJA";
const STORE_LOCATION = {
  street_name: "Avenida XV de Novembro",
  street_number: "29",
  city_name: "Cornélio Procópio",
  state_name: "Paraná",
  latitude: STORE_LAT,
  longitude: STORE_LON,
  reference: "Centro",
};

// Categoria (MCC) do caixa: tenta restaurante e cai para as próximas se a conta
// recusar; por último cria sem categoria.
const POS_CATEGORIES = [621102, 5812, 5814, 5999, null];

const MSG_SEM_PERMISSAO_POINT =
  "O Mercado Pago recusou o acesso às maquininhas Point. Confira se o Access Token é de produção e se a aplicação tem pagamentos presenciais (Point) habilitado.";

class MpHttpError extends Error {
  constructor(status, detail) {
    super(`Mercado Pago (HTTP ${status}): ${detail}`);
    this.status = status;
    this.detail = detail;
  }
}

const normalizeId = (value, max) =>
  String(value ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, max);

const stripAccents = (value) =>
  String(value ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .trim();

const normalizeTerminal = (t) => ({
  id: t.id,
  operatingMode: t.operating_mode ?? null,
  posId: t.pos_id != null ? String(t.pos_id) : null,
  storeId: t.store_id != null ? String(t.store_id) : null,
  externalPosId: t.external_pos_id ?? null,
});

export class MercadoPagoPointService {
  constructor(
    paymentSettingsService = new PaymentSettingsService(),
    appSettingRepository = new AppSettingRepository(),
  ) {
    this.paymentSettingsService = paymentSettingsService;
    this.appSettingRepository = appSettingRepository;
  }

  async #token() {
    const token = await this.paymentSettingsService.getMercadoPagoAccessToken();
    if (!token) {
      throw new AppError("Cadastre o Access Token do Mercado Pago em Admin → Pagamentos.", 422);
    }
    return token;
  }

  async #request(method, path, { body, headers } = {}) {
    const token = await this.#token();
    let response;
    try {
      response = await fetch(`${MP_API}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          ...headers,
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw new AppError("Não foi possível falar com o Mercado Pago. Tente de novo.", 502);
    }
    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (!response.ok) {
      const detail =
        (typeof data === "object" && (data?.message || data?.error || JSON.stringify(data))) ||
        String(text || "").slice(0, 300);
      throw new MpHttpError(response.status, detail);
    }
    return data;
  }

  #toAppError(err, fallback) {
    if (err instanceof AppError) return err;
    if (err instanceof MpHttpError) {
      if (err.status === 401 || err.status === 403) {
        return new AppError(MSG_SEM_PERMISSAO_POINT, 403);
      }
      return new AppError(`${fallback} ${err.detail}`.trim(), 502);
    }
    return err;
  }

  // Points da conta com o modo (PDV = integrado) e o caixa em que estão.
  // API nova (/terminals/v1) e, se recusada, a antiga (/point/integration-api).
  async listTerminals() {
    try {
      const data = await this.#request("GET", "/terminals/v1/list?limit=50");
      return (data?.data?.terminals ?? []).filter((t) => t?.id).map(normalizeTerminal);
    } catch (err) {
      if (!(err instanceof MpHttpError) || ![401, 403].includes(err.status)) {
        throw this.#toAppError(err, "Erro ao listar as maquininhas.");
      }
    }
    try {
      const data = await this.#request("GET", "/point/integration-api/devices?limit=50");
      return (data?.devices ?? []).filter((t) => t?.id).map(normalizeTerminal);
    } catch (err) {
      throw this.#toAppError(err, "Erro ao listar as maquininhas.");
    }
  }

  // Modo integrado: a Point passa a cobrar o que o sistema manda. Precisa
  // reiniciar a maquininha para aplicar.
  async activatePdv(terminalId) {
    const id = String(terminalId ?? "").trim();
    if (!id) throw new AppError("Informe a maquininha.", 422);
    try {
      return await this.#request("PATCH", "/terminals/v1/setup", {
        body: { terminals: [{ id, operating_mode: "PDV" }] },
      });
    } catch (err) {
      if (!(err instanceof MpHttpError) || ![401, 403].includes(err.status)) {
        throw this.#toAppError(err, "Erro ao ativar o modo integrado.");
      }
    }
    try {
      return await this.#request(
        "PATCH",
        `/point/integration-api/devices/${encodeURIComponent(id)}`,
        { body: { operating_mode: "PDV" } },
      );
    } catch (err) {
      throw this.#toAppError(err, "Erro ao ativar o modo integrado.");
    }
  }

  async #userId() {
    const me = await this.#request("GET", "/users/me");
    if (!me?.id) throw new AppError("Mercado Pago não retornou o usuário da conta.", 502);
    return String(me.id);
  }

  async #findStore(userId) {
    try {
      const data = await this.#request(
        "GET",
        `/users/${encodeURIComponent(userId)}/stores/search?external_id=${STORE_EXTERNAL_ID}`,
      );
      return data?.results?.[0] ?? null;
    } catch {
      return null;
    }
  }

  async #postStore(userId) {
    const body = {
      name: "Dubob",
      external_id: STORE_EXTERNAL_ID,
      location: { ...STORE_LOCATION },
    };
    const path = `/users/${encodeURIComponent(userId)}/stores`;
    try {
      return await this.#request("POST", path, { body });
    } catch (err) {
      // O MP só aceita a cidade escrita do jeito dele; a resposta traz a lista.
      const detail = String(err?.detail ?? "");
      const marker = "Valid values are:";
      if (!detail.includes("city_name") || !detail.includes(marker)) throw err;
      const valid = detail.split(marker)[1].split(",").map((c) => c.trim()).filter(Boolean);
      const match = valid.find((c) => stripAccents(c) === stripAccents(body.location.city_name));
      if (!match) throw err;
      body.location.city_name = match;
      return this.#request("POST", path, { body });
    }
  }

  async ensureStore() {
    try {
      const userId = await this.#userId();
      const saved = await this.appSettingRepository.get(MP_STORE_KEY);
      let cached = null;
      try {
        cached = saved?.value ? JSON.parse(saved.value) : null;
      } catch {
        cached = null;
      }
      if (cached?.userId === userId && cached?.storeId) return cached;

      let store = await this.#findStore(userId);
      if (!store) {
        try {
          store = await this.#postStore(userId);
        } catch (err) {
          store = await this.#findStore(userId);
          if (!store) throw err;
        }
      }
      const result = {
        userId,
        storeId: String(store.id),
        storeExternalId: store.external_id ?? STORE_EXTERNAL_ID,
      };
      await this.appSettingRepository.set(MP_STORE_KEY, JSON.stringify(result));
      return result;
    } catch (err) {
      throw this.#toAppError(err, "Erro ao criar a loja no Mercado Pago.");
    }
  }

  async #findPos(externalId) {
    try {
      const data = await this.#request("GET", `/pos?external_id=${encodeURIComponent(externalId)}`);
      return data?.results?.[0] ?? null;
    } catch {
      return null;
    }
  }

  // Caixa (POS) próprio do totem. Reaproveita se já existir no MP.
  async createPosForTotem(totem) {
    try {
      const store = await this.ensureStore();
      const externalId = normalizeId(`DUBOBTOTEM${totem.number}`, 39);
      let pos = await this.#findPos(externalId);

      if (!pos) {
        const baseBody = {
          name: String(totem.name || `Totem ${totem.number}`).slice(0, 44),
          fixed_amount: false,
          external_id: externalId,
          store_id: Number(store.storeId),
        };
        let lastError = null;
        for (const category of POS_CATEGORIES) {
          const body = category ? { ...baseBody, category } : baseBody;
          try {
            pos = await this.#request("POST", "/pos", {
              body,
              headers: { "X-Idempotency-Key": `${externalId}-${category ?? "none"}` },
            });
            break;
          } catch (err) {
            lastError = err;
            pos = await this.#findPos(externalId);
            if (pos) break;
            const detail = String(err?.detail ?? "").toLowerCase();
            const categoryProblem =
              detail.includes("category") || detail.includes("mcc");
            if (!categoryProblem) throw err;
          }
        }
        if (!pos) throw lastError ?? new AppError("Não foi possível criar o caixa.", 502);
      }

      return {
        mpPosId: String(pos.id),
        mpPosExternalId: pos.external_id ?? externalId,
      };
    } catch (err) {
      throw this.#toAppError(err, "Erro ao criar o caixa no Mercado Pago.");
    }
  }
}

// A Point está no caixa deste totem?
export const terminalInTotemPos = (terminal, totem) =>
  Boolean(
    (terminal.posId && totem.mpPosId && terminal.posId === String(totem.mpPosId)) ||
      (terminal.externalPosId &&
        totem.mpPosExternalId &&
        terminal.externalPosId === totem.mpPosExternalId),
  );
