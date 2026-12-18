import { z } from 'zod';
import { DATE_RE } from './ledger';

/** Request-validation helpers shared by the finance routes. */
export const isoDate = z.string().regex(DATE_RE, 'Use YYYY-MM-DD');
/** Empty form fields arrive as "" — treat them as "not given". */
export const blank = <T extends z.ZodType>(schema: T) => z.preprocess((v) => (v === '' || v === null ? undefined : v), schema.optional());
export const optDate = blank(isoDate);
export const optText = (max: number) => blank(z.string().max(max));
export const money = z.coerce.number().positive().max(1e11);
export const optMoney = blank(z.coerce.number().nonnegative().max(1e11));
export const optBool = blank(z.union([z.boolean(), z.enum(['true', 'false']).transform((v) => v === 'true')]));
