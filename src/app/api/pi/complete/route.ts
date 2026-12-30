import { NextRequest, NextResponse } from 'next/server';
import { sql } from '@/lib/db';
import { completePaymentSchema } from '@/lib/ledger-guard';

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const parsed = completePaymentSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid payload' }, { status: 400 });
    }

    const { paymentId, txid, network } = parsed.data;
    const apiKey = process.env.PI_API_KEY;
    if (!apiKey) {
      return NextResponse.json({ error: 'Server Pi key missing' }, { status: 500 });
    }

    const intents = await sql`
      SELECT id, user_id, symbol, amount, status
      FROM payment_intents
      WHERE pi_payment_id = ${paymentId} AND network = ${network}
      LIMIT 1
    `;

    if (intents.length === 0) {
      return NextResponse.json({ error: 'Payment intent not found' }, { status: 404 });
    }

    if (intents[0].status === 'completed') {
      return NextResponse.json({ completed: true, idempotent: true });
    }

    const piRes = await fetch(
      `https://api.minepi.com/v2/payments/${encodeURIComponent(paymentId)}/complete`,
      {
        method: 'POST',
        headers: {
          Authorization: `Key ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ txid }),
        cache: 'no-store',
      }
    );

    if (!piRes.ok) {
      const detail = await piRes.text();
      return NextResponse.json(
        { error: 'Pi complete failed', detail: detail.slice(0, 200) },
        { status: 502 }
      );
    }

    const intent = intents[0];

    await sql`
      UPDATE payment_intents
      SET status = 'completed', txid = ${txid}, updated_at = NOW()
      WHERE id = ${intent.id}
    `;

    await sql`
      INSERT INTO asset_balances (user_id, network, symbol, available_amount)
      VALUES (${intent.user_id}, ${network}, ${intent.symbol}, ${intent.amount})
      ON CONFLICT (user_id, network, symbol) DO UPDATE
      SET available_amount = asset_balances.available_amount + EXCLUDED.available_amount,
          updated_at = NOW()
    `;

    await sql`
      INSERT INTO ledger_entries (user_id, network, symbol, entry_type, delta_amount, reference_id)
      VALUES (${intent.user_id}, ${network}, ${intent.symbol}, 'deposit', ${intent.amount}, ${paymentId})
    `;

    return NextResponse.json({ completed: true });
  } catch {
    return NextResponse.json({ error: 'Completion error' }, { status: 500 });
  }
}
