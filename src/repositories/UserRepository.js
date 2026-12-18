import { prisma } from "../lib/prisma.js";
import { randomUUID } from "crypto";

// Raw SQL workaround: Prisma Client on Render may be stale (generated before
// phone/cpf/address columns were added). We use $queryRaw/$executeRaw for
// operations involving those columns.

const mapRow = (row) => ({
  id: row.id,
  name: row.name,
  email: row.email ?? null,
  phone: row.phone ?? null,
  cpf: row.cpf ?? null,
  address: row.address ?? null,
  passwordHash: row.passwordHash ?? row.passwordhash,
  role: row.role,
  createdAt: row.createdAt ?? row.createdat,
});

// Perfis criados depois do banco: garante o valor no enum antes de usar
const LATE_ROLES = ["TV", "PAINEL_DELIVERY", "CAIXA"];

async function ensureRoleValue(role) {
  if (!LATE_ROLES.includes(role)) return;

  await prisma.$executeRawUnsafe(`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_enum
        WHERE enumlabel = '${role}'
          AND enumtypid = '"Role"'::regtype
      ) THEN
        ALTER TYPE "Role" ADD VALUE '${role}';
      END IF;
    END $$
  `);
}

export class UserRepository {
  async findByEmail(email) {
    const rows = await prisma.$queryRaw`
      SELECT * FROM "User" WHERE "email" = ${email} LIMIT 1
    `;
    return rows[0] ? mapRow(rows[0]) : null;
  }

  async findByPhone(phone) {
    const rows = await prisma.$queryRaw`
      SELECT * FROM "User" WHERE "phone" = ${phone} LIMIT 1
    `;
    return rows[0] ? mapRow(rows[0]) : null;
  }

  async findByCpf(cpf) {
    const normalizedCpf = String(cpf || "").replace(/\D/g, "");
    const rows = await prisma.$queryRaw`
      SELECT * FROM "User"
      WHERE "cpf" = ${cpf}
        OR (${normalizedCpf.length === 11}
          AND regexp_replace(COALESCE("cpf", ''), '[^0-9]', '', 'g') = ${normalizedCpf})
      LIMIT 1
    `;
    return rows[0] ? mapRow(rows[0]) : null;
  }

  async findByEmailOrPhone(identifier) {
    const normalizedCpf = String(identifier || "").replace(/\D/g, "");
    const rows = await prisma.$queryRaw`
      SELECT * FROM "User"
      WHERE "email" = ${identifier}
        OR "phone" = ${identifier}
        OR "cpf" = ${identifier}
        OR (${normalizedCpf.length === 11}
          AND regexp_replace(COALESCE("cpf", ''), '[^0-9]', '', 'g') = ${normalizedCpf})
      LIMIT 1
    `;
    return rows[0] ? mapRow(rows[0]) : null;
  }

  async findById(id) {
    const rows = await prisma.$queryRaw`
      SELECT * FROM "User" WHERE "id" = ${id} LIMIT 1
    `;
    return rows[0] ? mapRow(rows[0]) : null;
  }

  async create({ name, email, phone, cpf, address, passwordHash, role }) {
    const VALID_ROLES = [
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
    ];
    const resolvedRole = VALID_ROLES.includes(role) ? role : "CLIENTE";
    const id = randomUUID();

    await ensureRoleValue(resolvedRole);

    // Step 1: insert with CLIENTE role via ORM (always valid in stale client)
    await prisma.user.create({
      data: {
        id,
        name,
        email: email ?? undefined,
        passwordHash,
        role: "CLIENTE",
      },
    });

    // Step 2: patch phone/cpf/address/role via raw SQL (bypasses stale enum)
    await prisma.$executeRawUnsafe(
      `UPDATE "User" SET "phone"=$1,"cpf"=$2,"address"=$3,"role"=$4::"Role","updatedAt"=NOW() WHERE "id"=$5`,
      phone ?? null,
      cpf ?? null,
      address ?? null,
      resolvedRole,
      id,
    );

    return this.findById(id);
  }
}
