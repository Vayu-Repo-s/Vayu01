import { z } from "zod";

/** bcrypt reads 72 bytes, and Supabase Auth rejects anything longer. */
const MAX_PASSWORD_BYTES = 72;

/** Client-safe rule for choosing a password. Never apply it to signing in. */
export const newPasswordSchema = z
  .string()
  .min(8, "Password must be at least 8 characters")
  .refine((value) => new TextEncoder().encode(value).length <= MAX_PASSWORD_BYTES, "Password is too long");
