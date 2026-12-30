import { z } from 'zod';
import { documentShape, entityId, isoDate, nonEmpty } from './common.js';
import { findBankDetails } from '../privacy/bank-details.js';

/**
 * Shorter than this, an organisation alias is too loose. Lower than an event alias's 8: an event alias is matched
 * across every mail subject, an organisation alias only inside one sentence the organiser wrote (a Telegram note, an
 * imported document), whole words, so "Glofox" (6) is safe there. 5 still keeps out "JUG", "GDG" and "MUG".
 */
export const MIN_ORGANISATION_ALIAS_LENGTH = 5;
export const OrganisationAliasSchema = z
  .string()
  .trim()
  .min(
    MIN_ORGANISATION_ALIAS_LENGTH,
    `an organisation alias shorter than ${String(MIN_ORGANISATION_ALIAS_LENGTH)} characters is too loose`,
  )
  .refine((v) => findBankDetails(v).length === 0, 'an alias is never a bank detail');

export const ORGANISATION_KINDS = ['venue', 'sponsor', 'user_group', 'company'] as const;
export const ORGANISATION_EVENT_ROLES = ['venue', 'co_host', 'sponsor'] as const;

export const ContactSchema = z
  .object({
    name: nonEmpty,
    email: z.email().optional(),
    role: nonEmpty.optional(),
  })
  .strict();

export const OrganisationHistoryItemSchema = z
  .object({
    eventId: entityId,
    role: z.enum(ORGANISATION_EVENT_ROLES),
    notes: z.string().optional(),
  })
  .strict();

export const OrganisationInputSchema = z
  .object({
    name: nonEmpty,
    /**
     * M6: other names the organiser writes for it ("Lisbon JUG" for "Java User Group Lisbon"), under the event alias
     * conflict rule (never another organisation's name or alias: organisationIdentifiers) with its own minimum length,
     * MIN_ORGANISATION_ALIAS_LENGTH.
     */
    aliases: z.array(OrganisationAliasSchema).optional(),
    kind: z.enum(ORGANISATION_KINDS),
    contacts: z.array(ContactSchema),
    capacity: z.number().int().positive().optional(),
    address: z.string().optional(),
    /** M12: its logo, a file the organiser supplied, for the opening slide of a joint event. Repository-relative. */
    logo: z
      .object({
        path: nonEmpty,
        addedAt: isoDate,
        /** Width over height, of the file as given. The slide fits the logo in its place; it never fills or crops. */
        aspectRatio: z.number().positive().optional(),
      })
      .strict()
      .optional(),
    history: z.array(OrganisationHistoryItemSchema),
    notes: z.string().optional(),
  })
  .strict();

export const OrganisationSchema = OrganisationInputSchema.extend(documentShape);
export const OrganisationPatchSchema = OrganisationInputSchema.partial();

export type OrganisationKind = (typeof ORGANISATION_KINDS)[number];
export type OrganisationEventRole = (typeof ORGANISATION_EVENT_ROLES)[number];
export type OrganisationInput = z.infer<typeof OrganisationInputSchema>;
export type Organisation = z.infer<typeof OrganisationSchema>;
export type OrganisationPatch = z.infer<typeof OrganisationPatchSchema>;
