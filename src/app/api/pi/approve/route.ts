import { NextRequest, NextResponse } from 'next/server';
import { sql } from '@/lib/db';
import { approvePaymentSchema, isRateSafe } from '@/lib/ledger-guard';

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const parsed = approvePaymentSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid payload' }, { status: 400 });
    }

    const data = parsed.data;
    if (!isRateSafe(data.currentRate, data.minAcceptableRate)) {
      return NextResponse.json(
        { error: 'Rate below protection threshold' },
        { status: 409 }
      );
    }

    const apiKey = process.env.PI_API_KEY;
    if (!apiKey) {
      return NextResponse.json({ error: 'Server Pi key missing' }, { status: 500 });
    }

    const existing = await sql`
      SELECT id, status FROM payment_intents WHERE pi_payment_id = ${data.paymentId} LIMIT 1
    `;
    if (existing.length > 0 && existing[0].status === 'approved') {
      return NextResponse.json({ approved: true, idempotent: true });
    }

    const piRes = await fetch(
      `https://api.minepi.com/v2/payments/${encodeURIComponent(data.paymentId)}/approve`,
      {
        method: 'POST',
        headers: {
          Authorization: `Key ${apiKey}`,
          'Content-Type': 'application/json',
        },
        cache: 'no-store',
      }
    );

    if (!piRes.ok) {
      const detail = await piRes.text();
      return NextResponse.json(
        { error: 'Pi approve failed', detail: detail.slice(0, 200) },
        { status: 502 }
      );
    }

    const users = await sql`
      INSERT INTO users (pi_uid, username)
      VALUES (${data.piUid}, ${data.username})
      ON CONFLICT (pi_uid) DO UPDATE SET username = EXCLUDED.username
      RETURNING id
    `;
    const userId = users[0].id;

    await sql`
      INSERT INTO payment_intents (
        pi_payment_id, user_id, network, symbol, amount,
        min_acceptable_rate, idempotency_key, status
      )
      VALUES (
        ${data.paymentId}, ${userId}, ${data.network}, ${data.symbol}, ${data.amount},
        ${data.minAcceptableRate}, ${data.idempotencyKey}, 'approved'
      )
      ON CONFLICT (pi_payment_id) DO UPDATE
      SET status = 'approved', updated_at = NOW()
    `;

    return NextResponse.json({ approved: true });
  } catch {
    return NextResponse.json({ error: 'Approval error' }, { status: 500 });
  }
}
