import dotenv from "dotenv";
import http from "http";
import { app } from "./app.js";
import { initializeSocketServer, onOrderEvent } from "./realtime/socketServer.js";
import { prisma } from "./lib/prisma.js";
import { whatsappService } from "./services/WhatsappService.js";
import { ifoodService } from "./services/IfoodService.js";
import { OrderService } from "./services/OrderService.js";

dotenv.config();

process.on("unhandledRejection", (reason) => {
  console.error("[unhandledRejection]", reason);
});

process.on("uncaughtException", (err) => {
  console.error("[uncaughtException]", err);
});

const port = Number(process.env.PORT || 3000);
const server = http.createServer(app);

initializeSocketServer(server);

// Auto-migrate new columns so the server never fails due to missing columns
async function runMigrations() {
  const migrations = [
    `CREATE TABLE IF NOT EXISTS "Comanda" ("id" TEXT NOT NULL, "name" TEXT NOT NULL, "number" INTEGER NOT NULL, "accessToken" TEXT NOT NULL, "isActive" BOOLEAN NOT NULL DEFAULT true, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "Comanda_pkey" PRIMARY KEY ("id"))`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "Comanda_number_key" ON "Comanda"("number")`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "Comanda_accessToken_key" ON "Comanda"("accessToken")`,
    `ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "comandaId" TEXT`,
    `ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "isPickup" BOOLEAN NOT NULL DEFAULT false`,
    `ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "assignedMotoboyId" TEXT`,
    `ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "deliveryCode" TEXT`,
    // Celular do pedido de entrega, para os avisos de WhatsApp
    `ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "contactPhone" TEXT`,
    // Número de exibição do pedido: loja 1 a 99, delivery 200 a 299 (o id continua único)
    `ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "number" INTEGER`,
    `CREATE SEQUENCE IF NOT EXISTS "OrderNumber_seq" MINVALUE 1 MAXVALUE 1000 CYCLE`,
    `ALTER TABLE "OrderItem" ADD COLUMN IF NOT EXISTS "notes" TEXT`,
    `ALTER TABLE "ProductSize" ADD COLUMN IF NOT EXISTS "label" TEXT`,
    // Adicional do açaí (do 5º ao 8º complemento) cobrado dentro do mesmo item.
    `INSERT INTO "Addon" ("id", "name", "price", "isActive", "createdAt", "updatedAt")
      VALUES ('db_addon_acai_extra_complementos', '4 complementos extras', 5.00, true, NOW(), NOW())
      ON CONFLICT ("id") DO NOTHING`,
    // Açaí puro: copo sem complementos inclusos. Nasce com os mesmos tamanhos e
    // preços do "Acai no Copo" (o dono ajusta no admin › Açaí › Copo e tamanhos).
    `INSERT INTO "Product" ("id", "name", "description", "category", "isActive", "createdAt", "updatedAt")
      VALUES ('db_acai_puro', 'Acai Puro', 'Acai sem sabor e sem complementos inclusos. Cada complemento e cobrado a parte.', 'Acai no Copo', true, NOW(), NOW())
      ON CONFLICT ("id") DO NOTHING`,
    `INSERT INTO "ProductSize" ("id", "productId", "size", "label", "price", "createdAt", "updatedAt")
      SELECT 'size_puro_' || ps."size", 'db_acai_puro', ps."size", ps."label", ps."price", NOW(), NOW()
      FROM "ProductSize" ps
      WHERE ps."productId" = 'db_acai_copo'
      ON CONFLICT ("productId", "size") DO NOTHING`,
    // No açaí puro, cada complemento que no outro açaí é incluso custa R$ 2,50.
    `INSERT INTO "Addon" ("id", "name", "price", "isActive", "createdAt", "updatedAt")
      VALUES ('db_addon_acai_complemento_puro', 'Complemento (acai puro)', 2.50, true, NOW(), NOW())
      ON CONFLICT ("id") DO NOTHING`,
    // Complementos do milk shake (R$ 3,00 cada, preço editável no admin).
    `INSERT INTO "Product" ("id", "name", "category", "isActive", "createdAt", "updatedAt")
      VALUES
        ('db_mscomp_leite_ninho', 'Leite Ninho', 'complemento milkshake', true, NOW(), NOW()),
        ('db_mscomp_ovomaltine', 'Ovomaltine', 'complemento milkshake', true, NOW(), NOW()),
        ('db_mscomp_pacoquinha', 'Paçoquinha', 'complemento milkshake', true, NOW(), NOW()),
        ('db_mscomp_leite_condensado', 'Leite Condensado', 'complemento milkshake', true, NOW(), NOW())
      ON CONFLICT ("id") DO NOTHING`,
    `INSERT INTO "ProductSize" ("id", "productId", "size", "label", "price", "createdAt", "updatedAt")
      SELECT 'size_' || p."id", p."id", 'PEQUENA', 'Adicional', 3.00, NOW(), NOW()
      FROM "Product" p
      WHERE p."id" IN ('db_mscomp_leite_ninho', 'db_mscomp_ovomaltine', 'db_mscomp_pacoquinha', 'db_mscomp_leite_condensado')
      ON CONFLICT ("productId", "size") DO NOTHING`,
    // Complementos "Sugestão" do açaí (aparecem antes dos outros): já cadastrados DESLIGADOS e
    // sem preço; o dono define o preço e ativa no admin quando quiser.
    `INSERT INTO "Product" ("id", "name", "category", "isActive", "createdAt", "updatedAt")
      VALUES
        ('db_sug_nutella', 'Nutella', 'complemento acai sugestao', false, NOW(), NOW()),
        ('db_sug_kit_kat', 'Kit Kat', 'complemento acai sugestao', false, NOW(), NOW()),
        ('db_sug_bis', 'Bis', 'complemento acai sugestao', false, NOW(), NOW()),
        ('db_sug_sonho_de_valsa', 'Sonho de Valsa', 'complemento acai sugestao', false, NOW(), NOW()),
        ('db_sug_ouro_branco', 'Ouro Branco', 'complemento acai sugestao', false, NOW(), NOW()),
        ('db_sug_pacoca', 'Paçoca', 'complemento acai sugestao', false, NOW(), NOW()),
        ('db_sug_leite_ninho', 'Leite Ninho', 'complemento acai sugestao', false, NOW(), NOW()),
        ('db_sug_kinder_bueno', 'Kinder Bueno', 'complemento acai sugestao', false, NOW(), NOW()),
        ('db_sug_ferrero_rocher', 'Ferrero Rocher', 'complemento acai sugestao', false, NOW(), NOW()),
        ('db_sug_oreo', 'Oreo', 'complemento acai sugestao', false, NOW(), NOW()),
        ('db_sug_prestigio', 'Prestígio', 'complemento acai sugestao', false, NOW(), NOW()),
        ('db_sug_mms', 'M&M''s', 'complemento acai sugestao', false, NOW(), NOW()),
        ('db_sug_marshmallow', 'Marshmallow', 'complemento acai sugestao', false, NOW(), NOW()),
        ('db_sug_gotas_chocolate', 'Gotas de Chocolate', 'complemento acai sugestao', false, NOW(), NOW()),
        ('db_sug_doce_de_leite', 'Doce de Leite', 'complemento acai sugestao', false, NOW(), NOW()),
        ('db_sug_mel', 'Mel', 'complemento acai sugestao', false, NOW(), NOW()),
        ('db_sug_chantilly', 'Chantilly', 'complemento acai sugestao', false, NOW(), NOW()),
        ('db_sug_coco_ralado', 'Coco Ralado', 'complemento acai sugestao', false, NOW(), NOW()),
        ('db_sug_manga', 'Manga', 'complemento acai sugestao', false, NOW(), NOW()),
        ('db_sug_uva', 'Uva', 'complemento acai sugestao', false, NOW(), NOW())
      ON CONFLICT ("id") DO NOTHING`,
    `INSERT INTO "ProductSize" ("id", "productId", "size", "label", "price", "createdAt", "updatedAt")
      SELECT 'size_' || p."id", p."id", 'PEQUENA', 'Adicional', 0, NOW(), NOW()
      FROM "Product" p
      WHERE p."id" LIKE 'db_sug_%'
      ON CONFLICT ("productId", "size") DO NOTHING`,
    // Complementos do açaí conforme a lista do cliente (roda UMA vez só: marca
    // em AppSetting, para não desfazer o que for mudado depois no admin).
    // Inclusos: leite condensado, leite em pó, banana, granola, granulado e as
    // coberturas. R$ 5,00: choco avelã, creme de leite ninho, creme de
    // amendoim, ganache preta, cookies cream, choco wafer branco e preto, mini
    // confete e ovomaltine. R$ 4,00: morango e kiwi. Fora da lista: ocultos.
    `DO $$
      BEGIN
        CREATE TABLE IF NOT EXISTS "AppSetting" (
          "key" TEXT PRIMARY KEY,
          "value" TEXT,
          "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        IF EXISTS (SELECT 1 FROM "AppSetting" WHERE "key" = 'migracao_complementos_acai_v1') THEN
          RETURN;
        END IF;

        UPDATE "Product" SET "category" = 'complemento acai premium', "isActive" = true, "updatedAt" = NOW()
          WHERE lower("category") = 'complemento acai'
            AND lower("name") IN ('chocolate com avela', 'creme de leite ninho', 'creme de amendoim',
              'ganache preto', 'cookies cream', 'choco wafer branco', 'choco wafer', 'mini confete',
              'ovomaltine', 'morango', 'kiwi');
        UPDATE "ProductSize" ps SET "price" = CASE WHEN lower(p."name") IN ('morango', 'kiwi') THEN 4.00 ELSE 5.00 END,
            "label" = 'Adicional', "updatedAt" = NOW()
          FROM "Product" p
          WHERE ps."productId" = p."id" AND p."category" = 'complemento acai premium'
            AND lower(p."name") IN ('chocolate com avela', 'creme de leite ninho', 'creme de amendoim',
              'ganache preto', 'cookies cream', 'choco wafer branco', 'choco wafer', 'mini confete',
              'ovomaltine', 'morango', 'kiwi');

        -- Ovomaltine não existia nos complementos do açaí: cria já premium
        INSERT INTO "Product" ("id", "name", "category", "isActive", "createdAt", "updatedAt")
          SELECT 'db_premium_ovomaltine', 'Ovomaltine', 'complemento acai premium', true, NOW(), NOW()
          WHERE NOT EXISTS (
            SELECT 1 FROM "Product"
            WHERE "category" = 'complemento acai premium' AND lower("name") = 'ovomaltine'
          )
          ON CONFLICT ("id") DO NOTHING;
        INSERT INTO "ProductSize" ("id", "productId", "size", "label", "price", "createdAt", "updatedAt")
          SELECT 'size_' || p."id", p."id", 'PEQUENA', 'Adicional', 5.00, NOW(), NOW()
          FROM "Product" p
          WHERE p."id" = 'db_premium_ovomaltine'
          ON CONFLICT ("productId", "size") DO NOTHING;

        UPDATE "Product" SET "isActive" = false, "updatedAt" = NOW()
          WHERE lower("category") = 'complemento acai'
            AND lower("name") IN ('amendoim triturado', 'ganache branco', 'wafer branco');

        INSERT INTO "Product" ("id", "name", "category", "isActive", "createdAt", "updatedAt")
          VALUES
            ('db_cobertura_chocolate', 'Cobertura de Chocolate', 'complemento acai', true, NOW(), NOW()),
            ('db_cobertura_brigadeiro', 'Cobertura de Brigadeiro', 'complemento acai', true, NOW(), NOW()),
            ('db_cobertura_morango', 'Cobertura de Morango', 'complemento acai', true, NOW(), NOW()),
            ('db_cobertura_caramelo', 'Cobertura de Caramelo', 'complemento acai', true, NOW(), NOW())
          ON CONFLICT ("id") DO NOTHING;
        INSERT INTO "ProductSize" ("id", "productId", "size", "label", "price", "createdAt", "updatedAt")
          SELECT 'size_' || p."id", p."id", 'MEDIA', 'Config', 0, NOW(), NOW()
          FROM "Product" p
          WHERE p."id" LIKE 'db_cobertura_%'
          ON CONFLICT ("productId", "size") DO NOTHING;

        INSERT INTO "AppSetting" ("key", "value", "updatedAt")
          VALUES ('migracao_complementos_acai_v1', 'feito', NOW());
      END $$`,
    // "Mais pedidos" do milk shake: aparecem no topo de cada linha, na ordem
    // do número (null = só em "Todos"). Marca-se/desmarca-se no admin.
    `ALTER TABLE "Product" ADD COLUMN IF NOT EXISTS "featuredRank" INTEGER`,
    // Carga inicial com a lista do cliente (roda UMA vez só).
    `DO $$
      BEGIN
        CREATE TABLE IF NOT EXISTS "AppSetting" (
          "key" TEXT PRIMARY KEY,
          "value" TEXT,
          "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        IF EXISTS (SELECT 1 FROM "AppSetting" WHERE "key" = 'mais_pedidos_milkshake_v1') THEN
          RETURN;
        END IF;

        -- "Leite Condensado" não existia na linha tradicional
        INSERT INTO "Product" ("id", "name", "category", "isActive", "createdAt", "updatedAt")
          SELECT 'db_mstrad_leite_condensado', 'Leite Condensado', 'sabor milkshake tradicional', true, NOW(), NOW()
          WHERE NOT EXISTS (
            SELECT 1 FROM "Product"
            WHERE lower("category") = 'sabor milkshake tradicional' AND lower("name") = 'leite condensado'
          )
          ON CONFLICT ("id") DO NOTHING;
        INSERT INTO "ProductSize" ("id", "productId", "size", "label", "price", "createdAt", "updatedAt")
          SELECT 'size_' || p."id", p."id", 'MEDIA', 'Config', 0, NOW(), NOW()
          FROM "Product" p
          WHERE p."id" = 'db_mstrad_leite_condensado'
          ON CONFLICT ("productId", "size") DO NOTHING;

        UPDATE "Product" SET "featuredRank" = CASE lower("name") WHEN 'chocolate' THEN 1 WHEN 'morango' THEN 2 WHEN 'leite condensado' THEN 3 WHEN 'sensacao' THEN 4 WHEN 'sonho de valsa' THEN 5 WHEN 'abacaxi com menta' THEN 6 WHEN 'chocomenta' THEN 7 WHEN 'blue ice' THEN 8 WHEN 'chicletes' THEN 9 WHEN 'brigadeiro' THEN 10 WHEN 'danoninho' THEN 11 WHEN 'mousse de limao' THEN 12 WHEN 'mousse de maracuja' THEN 13 WHEN 'mousse de morango' THEN 14 END, "updatedAt" = NOW()
          WHERE lower("category") = 'sabor milkshake tradicional'
            AND lower("name") IN ('chocolate', 'morango', 'leite condensado', 'sensacao', 'sonho de valsa', 'abacaxi com menta', 'chocomenta', 'blue ice', 'chicletes', 'brigadeiro', 'danoninho', 'mousse de limao', 'mousse de maracuja', 'mousse de morango');
        UPDATE "Product" SET "featuredRank" = CASE lower("name") WHEN 'ovomaltine' THEN 1 WHEN 'leite ninho' THEN 2 WHEN 'bis branco' THEN 3 WHEN 'charger' THEN 4 WHEN 'bis preto' THEN 5 WHEN 'leite ninho trufado' THEN 6 WHEN 'trufa chocolate' THEN 7 WHEN 'trufa de prestigio' THEN 8 END, "updatedAt" = NOW()
          WHERE lower("category") = 'sabor milkshake especial'
            AND lower("name") IN ('ovomaltine', 'leite ninho', 'bis branco', 'charger', 'bis preto', 'leite ninho trufado', 'trufa chocolate', 'trufa de prestigio');
        UPDATE "Product" SET "featuredRank" = CASE lower("name") WHEN 'leite ninho ao vinho' THEN 1 WHEN 'morango ao vinho' THEN 2 WHEN 'uva ao vinho' THEN 3 END, "updatedAt" = NOW()
          WHERE lower("category") = 'sabor milkshake alcoolico'
            AND lower("name") IN ('leite ninho ao vinho', 'morango ao vinho', 'uva ao vinho');
        UPDATE "Product" SET "featuredRank" = CASE lower("name") WHEN 'nutella' THEN 1 WHEN 'kinder bueno' THEN 2 WHEN 'kinder ovo' THEN 3 WHEN 'ferrero rocher' THEN 4 END, "updatedAt" = NOW()
          WHERE lower("category") = 'sabor milkshake premium'
            AND lower("name") IN ('nutella', 'kinder bueno', 'kinder ovo', 'ferrero rocher');

        INSERT INTO "AppSetting" ("key", "value", "updatedAt")
          VALUES ('mais_pedidos_milkshake_v1', 'feito', NOW());
      END $$`,
    // Pedidos que vêm de fora (iFood): origem, id lá fora e dados da entrega
    `ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "externalSource" TEXT`,
    `ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "externalId" TEXT`,
    `ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "externalDisplayId" TEXT`,
    `ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "externalPayload" JSONB`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "Order_externalSource_externalId_key" ON "Order"("externalSource", "externalId")`,
    // Dono dos pedidos do iFood (sem e-mail/telefone: não faz login) e o item
    // usado quando o produto do iFood não tem par no cardápio
    `INSERT INTO "User" ("id", "name", "passwordHash", "role", "createdAt", "updatedAt")
      VALUES ('db_user_ifood', 'iFood', '!', 'CLIENTE', NOW(), NOW())
      ON CONFLICT ("id") DO NOTHING`,
    `INSERT INTO "Product" ("id", "name", "category", "isActive", "createdAt", "updatedAt")
      VALUES ('db_ifood_item', 'Item iFood', 'ifood', false, NOW(), NOW())
      ON CONFLICT ("id") DO NOTHING`,
    `DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_enum
          WHERE enumlabel = 'TV'
            AND enumtypid = '"Role"'::regtype
        ) THEN
          ALTER TYPE "Role" ADD VALUE 'TV';
        END IF;
      END $$`,
    `DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_enum
          WHERE enumlabel = 'PAINEL_DELIVERY'
            AND enumtypid = '"Role"'::regtype
        ) THEN
          ALTER TYPE "Role" ADD VALUE 'PAINEL_DELIVERY';
        END IF;
      END $$`,
    `DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_enum
          WHERE enumlabel = 'CAIXA'
            AND enumtypid = '"Role"'::regtype
        ) THEN
          ALTER TYPE "Role" ADD VALUE 'CAIXA';
        END IF;
      END $$`,
    // Cards das opções do açaí (com 4 complementos, sugestão, puro): foto,
    // título e texto editáveis no admin › Açaí › Opções do açaí. Não são vendidos.
    `INSERT INTO "Product" ("id", "name", "description", "category", "isActive", "createdAt", "updatedAt")
      VALUES
        ('db_acai_opcao_completo', 'Açaí com 4 complementos', 'Escolha o tamanho, o sabor e 4 complementos inclusos.', 'adicionais opcao acai', true, NOW(), NOW()),
        ('db_acai_opcao_sugestao', 'Açaí sugestão', 'Escolha o tamanho e uma sugestão já montada pela casa.', 'adicionais opcao acai', true, NOW(), NOW()),
        ('db_acai_opcao_puro', 'Açaí puro', 'Escolha o tamanho e os complementos (+ R$ 2,50 cada).', 'adicionais opcao acai', true, NOW(), NOW())
      ON CONFLICT ("id") DO NOTHING`,
    `INSERT INTO "ProductSize" ("id", "productId", "size", "label", "price", "createdAt", "updatedAt")
      SELECT 'size_' || p."id", p."id", 'MEDIA', 'Config', 0, NOW(), NOW()
      FROM "Product" p
      WHERE p."id" IN ('db_acai_opcao_completo', 'db_acai_opcao_sugestao', 'db_acai_opcao_puro')
      ON CONFLICT ("productId", "size") DO NOTHING`,
    // Tabela de preços de dez/2026 (roda UMA vez só; depois vale o que for
    // editado no admin): milk shake Tradicional, Especial e Premium e açaí puro.
    `DO $$
      BEGIN
        CREATE TABLE IF NOT EXISTS "AppSetting" (
          "key" TEXT PRIMARY KEY,
          "value" TEXT,
          "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        IF EXISTS (SELECT 1 FROM "AppSetting" WHERE "key" = 'tabela_precos_2026_12_v1') THEN
          RETURN;
        END IF;

        UPDATE "ProductSize" ps SET "price" = t."price", "updatedAt" = NOW()
          FROM (VALUES
            ('db_milkshake_tradicional', 'PEQUENA', 11.00),
            ('db_milkshake_tradicional', 'MEDIA', 15.00),
            ('db_milkshake_tradicional', 'GRANDE', 18.00),
            ('db_milkshake_tradicional', 'FAMILIA', 25.00),
            ('db_milkshake_especial', 'PEQUENA', 15.00),
            ('db_milkshake_especial', 'MEDIA', 20.00),
            ('db_milkshake_especial', 'GRANDE', 25.00),
            ('db_milkshake_especial', 'FAMILIA', 32.00),
            ('db_milkshake_premium', 'PEQUENA', 20.00),
            ('db_milkshake_premium', 'MEDIA', 25.00),
            ('db_milkshake_premium', 'GRANDE', 32.00),
            ('db_milkshake_premium', 'FAMILIA', 40.00),
            ('db_acai_puro', 'PEQUENA', 18.00),
            ('db_acai_puro', 'MEDIA', 24.00),
            ('db_acai_puro', 'GRANDE', 30.00)
          ) AS t("productId", "size", "price")
          WHERE ps."productId" = t."productId" AND ps."size"::text = t."size";

        INSERT INTO "AppSetting" ("key", "value", "updatedAt")
          VALUES ('tabela_precos_2026_12_v1', 'feito', NOW());
      END $$`,
    // Copos prontos (Açaí sugestão) de partida: preço = açaí com 4 complementos
    // + os premium que levam. Foto emprestada do complemento principal.
    // Roda UMA vez só: depois o dono edita, desliga ou apaga no admin.
    `DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM "AppSetting" WHERE "key" = 'copos_prontos_iniciais_v1') THEN
          RETURN;
        END IF;

        INSERT INTO "Product" ("id", "name", "description", "imageUrl", "category", "isActive", "createdAt", "updatedAt")
          SELECT t."id", t."name", t."description",
            (SELECT p."imageUrl" FROM "Product" p
              WHERE lower(p."category") = 'complemento acai premium' AND p."name" = t."foto" AND p."imageUrl" IS NOT NULL
              LIMIT 1),
            'acai pronto', true, NOW(), NOW()
          FROM (VALUES
        ('db_pronto_ninho_morango', 'Ninho com Morango', 'Açaí tradicional, creme de leite Ninho, morango, leite em pó e leite condensado', 'Creme de Leite Ninho'),
        ('db_pronto_ovomaltine', 'Ovomaltine', 'Açaí tradicional, Ovomaltine, banana, granulado e leite condensado', 'Ovomaltine'),
        ('db_pronto_avela_crocante', 'Avelã Crocante', 'Açaí de chocolate, chocolate com avelã, choco wafer, granola e cobertura de chocolate', 'Chocolate com Avela'),
        ('db_pronto_frutas', 'Frutas', 'Açaí tradicional, morango, kiwi, banana, granola e leite condensado', 'Kiwi'),
        ('db_pronto_cookies', 'Cookies', 'Açaí trufa branca, cookies cream, ganache preto, granulado e leite condensado', 'Cookies Cream')
          ) AS t("id", "name", "description", "foto")
          ON CONFLICT ("id") DO NOTHING;

        INSERT INTO "ProductSize" ("id", "productId", "size", "label", "price", "createdAt", "updatedAt")
          SELECT 'size_' || t."id" || '_' || t."size", t."id", t."size"::"ProductSizeEnum", t."label", t."price", NOW(), NOW()
          FROM (VALUES
        ('db_pronto_ninho_morango', 'PEQUENA', 'P - 300 ml', 30.00),
        ('db_pronto_ninho_morango', 'MEDIA', 'M - 400 ml', 37.00),
        ('db_pronto_ninho_morango', 'GRANDE', 'G - 500 ml', 44.00),
        ('db_pronto_ovomaltine', 'PEQUENA', 'P - 300 ml', 26.00),
        ('db_pronto_ovomaltine', 'MEDIA', 'M - 400 ml', 33.00),
        ('db_pronto_ovomaltine', 'GRANDE', 'G - 500 ml', 40.00),
        ('db_pronto_avela_crocante', 'PEQUENA', 'P - 300 ml', 31.00),
        ('db_pronto_avela_crocante', 'MEDIA', 'M - 400 ml', 38.00),
        ('db_pronto_avela_crocante', 'GRANDE', 'G - 500 ml', 45.00),
        ('db_pronto_frutas', 'PEQUENA', 'P - 300 ml', 29.00),
        ('db_pronto_frutas', 'MEDIA', 'M - 400 ml', 36.00),
        ('db_pronto_frutas', 'GRANDE', 'G - 500 ml', 43.00),
        ('db_pronto_cookies', 'PEQUENA', 'P - 300 ml', 31.00),
        ('db_pronto_cookies', 'MEDIA', 'M - 400 ml', 38.00),
        ('db_pronto_cookies', 'GRANDE', 'G - 500 ml', 45.00)
          ) AS t("id", "size", "label", "price")
          ON CONFLICT ("productId", "size") DO NOTHING;

        INSERT INTO "AppSetting" ("key", "value", "updatedAt")
          VALUES ('copos_prontos_iniciais_v1', 'feito', NOW());
      END $$`,
    // Açaí com 4 complementos inclusos, tabela de dez/2026 (roda UMA vez só)
    `DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM "AppSetting" WHERE "key" = 'tabela_precos_acai_2026_12_v1') THEN
          RETURN;
        END IF;

        UPDATE "ProductSize" ps SET "price" = t."price", "updatedAt" = NOW()
          FROM (VALUES
            ('PEQUENA', 21.00),
            ('MEDIA', 28.00),
            ('GRANDE', 35.00)
          ) AS t("size", "price")
          WHERE ps."productId" = 'db_acai_copo' AND ps."size"::text = t."size";

        INSERT INTO "AppSetting" ("key", "value", "updatedAt")
          VALUES ('tabela_precos_acai_2026_12_v1', 'feito', NOW());
      END $$`,
  ];
  for (const sql of migrations) {
    try {
      await prisma.$executeRawUnsafe(sql);
    } catch (err) {
      console.error("[migration] falhou:", sql, err.message);
    }
  }
  console.log("[migration] colunas verificadas/criadas com sucesso");
}

runMigrations().then(() => {
  // Avisos de WhatsApp do delivery (só envia se estiver ligado no admin)
  onOrderEvent((type, payload) => whatsappService.onOrderEvent(type, payload));
  whatsappService.iniciar();
  // Pedidos do iFood (só consulta se estiver ligado no admin)
  onOrderEvent((type, payload) => ifoodService.onOrderEvent(type, payload));
  ifoodService.iniciar();
  // Caixa do delivery: confere a cada minuto os pagamentos das maquininhas
  // que ainda não deram baixa em nenhum pedido
  const conferenciaCaixa = new OrderService();
  const conferirCaixa = () =>
    conferenciaCaixa.reconcileDeliveryPayments().catch((err) =>
      console.warn("[caixa delivery] conferência:", err.message),
    );
  setTimeout(conferirCaixa, 20_000);
  setInterval(conferirCaixa, 60_000);
  server.listen(port, () => {
    console.log(`API Dubob rodando na porta ${port}`);
  });
});
