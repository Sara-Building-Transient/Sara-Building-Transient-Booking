import type { ExtractTablesWithRelations } from "drizzle-orm";
import { and, eq, sql } from "drizzle-orm";
import type { NodePgQueryResultHKT } from "drizzle-orm/node-postgres";
import type { PgTransaction } from "drizzle-orm/pg-core";
import type { db } from "@/db";
import type * as schema from "@/db/schema";
import { bookings, ledgerTransactions } from "@/db/schema";
import type { PaymentMethod } from "@/db/schema/enums";
import { isProtectedLedgerTransaction } from "./ledger.constants";
import { EDITABLE_CHARGE_FIELDS, type EditChargeInput } from "./schemas";

export type DbClient =
	| typeof db
	| PgTransaction<
			NodePgQueryResultHKT,
			typeof schema,
			ExtractTablesWithRelations<typeof schema>
	  >;

export {
	isProtectedLedgerTransaction,
	RESERVATION_ADVANCE_DESCRIPTION,
	RESERVATION_BALANCE_DESCRIPTION,
	WALK_IN_ROOM_CHARGE_DESCRIPTION,
} from "./ledger.constants";

export function normalizeReferenceNumber(
	paymentMethod: PaymentMethod,
	referenceNumber?: string | null,
): string | null {
	if (paymentMethod === "CASH") return null;
	return referenceNumber?.trim() || null;
}

// Columns to set on a ledger line when it is marked paid: when the payment was
// received and which user recorded it. Spread into every insert or update that
// sets isPaid to true.
export function paidStamp(userId: string) {
	return { paidAt: sql`now()`, recordedBy: userId };
}

export async function computeRemainingBalance(
	bookingId: number,
	tx: DbClient,
): Promise<number> {
	const rows = await tx
		.select({
			amount: ledgerTransactions.amount,
			isPaid: ledgerTransactions.isPaid,
		})
		.from(ledgerTransactions)
		.where(eq(ledgerTransactions.bookingId, bookingId));

	let remainingBalance = 0;
	for (const row of rows) {
		if (!row.isPaid) {
			remainingBalance += Number(row.amount) || 0;
		}
	}
	return remainingBalance;
}

export async function syncBookingPaymentStatus(
	bookingId: number,
	tx: DbClient,
): Promise<void> {
	const remainingBalance = await computeRemainingBalance(bookingId, tx);
	const paymentStatus = remainingBalance > 0 ? "CURRENT" : "PAID_IN_FULL";

	await tx
		.update(bookings)
		.set({ paymentStatus })
		.where(eq(bookings.id, bookingId));
}

export async function getBookingForLedger(
	bookingId: number,
	tx: DbClient,
): Promise<{ id: number; status: string; roomId: number }> {
	const rows = await tx
		.select({
			id: bookings.id,
			status: bookings.status,
			roomId: bookings.roomId,
		})
		.from(bookings)
		.where(eq(bookings.id, bookingId))
		.limit(1);

	if (!rows[0]) {
		throw new Error("Booking not found");
	}

	return rows[0];
}

export async function getLedgerTransactionWithBooking(
	transactionId: number,
	tx: DbClient,
) {
	const rows = await tx
		.select({
			transaction: ledgerTransactions,
			bookingStatus: bookings.status,
		})
		.from(ledgerTransactions)
		.innerJoin(bookings, eq(ledgerTransactions.bookingId, bookings.id))
		.where(eq(ledgerTransactions.id, transactionId))
		.limit(1);

	const row = rows[0];
	// The inner join only matches booking charges, so bookingId is always set
	// here; the check narrows the type for callers. Lease charges are not
	// handled by these booking endpoints.
	if (!row || row.transaction.bookingId === null) {
		throw new Error("Transaction not found");
	}

	return {
		...row,
		transaction: { ...row.transaction, bookingId: row.transaction.bookingId },
	};
}

export async function countUnpaidTransactions(
	bookingId: number,
	tx: DbClient,
): Promise<number> {
	const rows = await tx
		.select({ id: ledgerTransactions.id })
		.from(ledgerTransactions)
		.where(
			and(
				eq(ledgerTransactions.bookingId, bookingId),
				eq(ledgerTransactions.isPaid, false),
			),
		);

	return rows.length;
}

type LedgerLine = typeof ledgerTransactions.$inferSelect;

// Who may change what on a charge. Throws with a message for the user when
// the edit is not allowed; returns nothing when it is.
export function assertCanEditCharge({
	line,
	bookingStatus,
	isAdmin,
	input,
}: {
	line: LedgerLine;
	bookingStatus: string;
	isAdmin: boolean;
	input: EditChargeInput;
}): void {
	if (line.isPaid) {
		if (!isAdmin) {
			throw new Error("Only admins can edit paid charges");
		}
		if (!input.reason) {
			throw new Error("A reason is required to edit a paid charge");
		}
	} else if (
		input.paymentMethod !== undefined ||
		input.referenceNumber !== undefined ||
		input.paidAt !== undefined
	) {
		throw new Error(
			"Payment details can only be changed on paid charges. Record a payment instead.",
		);
	}

	if (!isAdmin && bookingStatus !== "CHECKED_IN") {
		throw new Error("Charges can only be edited while the guest is checked in");
	}

	if (
		isProtectedLedgerTransaction(line) &&
		input.description !== undefined &&
		input.description !== line.description
	) {
		throw new Error("The description of this charge cannot be changed");
	}

	if (input.utilityType !== undefined && line.category !== "UTILITY") {
		throw new Error("Only utility charges have a utility type");
	}
}

type EditableChargeField = (typeof EDITABLE_CHARGE_FIELDS)[number];
export type ChargeChanges = Partial<Pick<LedgerLine, EditableChargeField>>;

// Compares a stored value with a new one, treating "same meaning, different
// text" as equal: "150.0000" vs 150, or one moment written in two timezones.
function isSameValue(
	key: EditableChargeField,
	before: unknown,
	after: unknown,
): boolean {
	if (before == null || after == null) {
		return (before ?? null) === (after ?? null);
	}
	if (key === "amount") return Number(before) === Number(after);
	if (key === "paidAt") {
		return (
			new Date(String(before)).getTime() === new Date(String(after)).getTime()
		);
	}
	return before === after;
}

// Turns an edit request into the columns to update: values are converted to
// how the database stores them, and fields that would not change are dropped.
export function buildChargeChanges(
	line: LedgerLine,
	input: EditChargeInput,
): ChargeChanges {
	const next: ChargeChanges = {};

	if (input.amount !== undefined) next.amount = input.amount.toFixed(4);
	if (input.description !== undefined) next.description = input.description;
	if (input.utilityType !== undefined) next.utilityType = input.utilityType;
	if (input.paidAt !== undefined) {
		next.paidAt = new Date(input.paidAt).toISOString();
	}

	if (
		input.paymentMethod !== undefined ||
		input.referenceNumber !== undefined
	) {
		const method = input.paymentMethod ?? line.paymentMethod;
		if (input.paymentMethod !== undefined) {
			next.paymentMethod = input.paymentMethod;
		}
		next.referenceNumber = method
			? normalizeReferenceNumber(
					method,
					input.referenceNumber ?? line.referenceNumber,
				)
			: null;
	}

	const changes: ChargeChanges = {};
	for (const key of EDITABLE_CHARGE_FIELDS) {
		if (key in next && !isSameValue(key, line[key], next[key])) {
			Object.assign(changes, { [key]: next[key] });
		}
	}
	return changes;
}

// Copies only the given fields out of a row, for the audit log.
export function pickFields(
	row: LedgerLine,
	keys: string[],
): Record<string, unknown> {
	return Object.fromEntries(
		keys.map((key) => [key, row[key as keyof LedgerLine]]),
	);
}
