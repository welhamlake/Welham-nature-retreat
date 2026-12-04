
import pg from 'pg';
import { Resend } from 'resend';
import {
  createHash,
  timingSafeEqual,
  randomUUID
} from 'node:crypto';

const { Pool } = pg;

const FROM =
  'Welham Nature Retreat <bookings@welhamlakenature.co.uk>';

const OWNER_EMAIL = 'welhamlake@live.co.uk';

function passwordMatches(input, expected) {
  if (typeof input !== 'string' || !expected) {
    return false;
  }

  const a = createHash('sha256')
    .update(input).digest();

  const b = createHash('sha256')
    .update(expected).digest();

  return timingSafeEqual(a, b);
}

function escapeHtml(value) {
  return String(value ?? '').replace(
    /[&<>"']/g,
    c => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;'
    })[c]
  );
}

function page(content) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport"
content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<meta name="referrer" content="no-referrer">
<title>Welham Lake Gift Voucher Email</title>
<style>
body{
  background:#f3f5f1;
  color:#243328;
  font:16px Arial,sans-serif;
  padding:20px;
}
.panel{
  max-width:550px;
  margin:30px auto;
  background:white;
  padding:25px;
  border-radius:12px;
}
a{color:#234735}
</style>
</head>
<body>
<div class="panel">${content}</div>
</body>
</html>`;
}

function connection() {
  return new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: {
      rejectUnauthorized: true,
      ...(process.env.SUPABASE_CA_CERT
        ? { ca: process.env.SUPABASE_CA_CERT }
        : {})
    },
    max: 1,
    connectionTimeoutMillis: 5000
  });
}

function getBody(req) {
  if (typeof req.body === 'string') {
    return Object.fromEntries(
      new URLSearchParams(req.body)
    );
  }

  return req.body || {};
}

function voucherHtml(v) {
  const expiry = new Date(v.expires_at)
    .toLocaleDateString('en-GB', {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      timeZone: 'Europe/London'
    });

  const recipient = escapeHtml(v.recipient_name);
  const voucher = escapeHtml(v.voucher_type);
  const reference = escapeHtml(v.reference);
  const message = escapeHtml(
    v.personal_message || ''
  );
  const amount = escapeHtml(
    Number(v.amount).toFixed(2)
  );

  return `<!doctype html>
<html>
<body style="margin:0;padding:20px;
background:#f3f5f1;font-family:Arial,sans-serif;
color:#243328">
<div style="max-width:650px;margin:auto;
background:white;border-radius:12px;
overflow:hidden">
<img
src="https://www.welhamlakenature.co.uk/images/welham-gift-voucher.jpg"
alt="Welham Lake"
style="width:100%;display:block">
<div style="padding:25px">
<h2 style="color:#234735">
Welham Lake Nature Retreat
</h2>
<h1>Gift Voucher</h1>
<p>This gift voucher is for:</p>
<h2>${recipient}</h2>
<p><strong>Experience:</strong> ${voucher}</p>
<p><strong>Value:</strong> £${amount}</p>
${message ? `<p><em>${message}</em></p>` : ''}
<hr>
<p><strong>Voucher reference:</strong>
${reference}</p>
<p><strong>Valid until:</strong>
${escapeHtml(expiry)}</p>
<p>To redeem your voucher, contact Welham Lake
and quote your voucher reference.</p>
<p>
<a href="https://www.welhamlakenature.co.uk">
www.welhamlakenature.co.uk
</a>
</p>
</div>
</div>
</body>
</html>`;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader(
    'X-Robots-Tag',
    'noindex, nofollow'
  );
  res.setHeader(
    'Referrer-Policy',
    'no-referrer'
  );
  res.setHeader(
    'Content-Type',
    'text/html; charset=utf-8'
  );

  if (req.method !== 'POST') {
    return res.status(405).send(
      page('<h2>Method not allowed</h2>')
    );
  }

  const body = getBody(req);

  if (!passwordMatches(
    body.password,
    process.env.BOOKING_ADMIN_PASSWORD
  )) {
    return res.status(403).send(
      page('<h2>Incorrect owner password</h2>')
    );
  }

  const reference = String(body.reference || '');

  if (!/^WGV-[A-F0-9]{8}$/.test(reference)) {
    return res.status(400).send(
      page('<h2>Invalid voucher reference</h2>')
    );
  }

  if (
    !process.env.DATABASE_URL ||
    !process.env.RESEND_API_KEY
  ) {
    return res.status(503).send(
      page('<h2>Email service unavailable</h2>')
    );
  }

  const pool = connection();
  const token = randomUUID();

  try {
    // Atomically claim the voucher for emailing.
    // Only one request can claim it.
    const claimed = await pool.query(`
      UPDATE public.gift_vouchers
      SET voucher_email_status='processing',
          voucher_email_claim_token=$2,
          voucher_email_claimed_at=NOW()
      WHERE reference=$1
        AND status='issued'
        AND payment_status='paid'
        AND expires_at >= NOW()
        AND voucher_email_sent_at IS NULL
        AND voucher_email_claim_token IS NULL
        AND (
          voucher_email_status IS NULL
          OR voucher_email_status IN (
            'not_sent',
            'failed'
          )
        )
      RETURNING
        reference,
        voucher_type,
        amount,
        buyer_name,
        buyer_email,
        recipient_name,
        personal_message,
        expires_at
    `, [reference, token]);

    if (claimed.rowCount !== 1) {
      return res.status(409).send(page(`
        <h2>Email not sent</h2>
        <p>This voucher has already been emailed,
        is being processed, or is not eligible.</p>
        <p>If an earlier attempt failed, check
        Resend's email logs before retrying.</p>
        <p><a href="/api/gift-voucher-admin">
        Return to dashboard</a></p>
      `));
    }

    const v = claimed.rows[0];

    const resend = new Resend(
      process.env.RESEND_API_KEY
    );

    // The reference is stable across attempts.
    // Resend's idempotency key helps avoid
    // duplicates if the request is retried.
    const sent = await resend.emails.send(
      {
        from: FROM,
        to: [v.buyer_email],
        replyTo: OWNER_EMAIL,
        subject:
          `Your Welham Lake Gift Voucher - ${reference}`,
        html: voucherHtml(v)
      },
      {
        idempotencyKey:
          `welham-voucher-${reference}`
      }
    );

    if (sent.error || !sent.data?.id) {
      throw new Error(
        sent.error?.message ||
        'Email not accepted by provider'
      );
    }

    const updated = await pool.query(`
      UPDATE public.gift_vouchers
      SET voucher_email_status='submitted',
          voucher_email_sent_at=NOW(),
          voucher_email_provider_id=$3
      WHERE reference=$1
        AND voucher_email_claim_token=$2
        AND voucher_email_status='processing'
      RETURNING reference
    `, [reference, token, sent.data.id]);

    if (updated.rowCount !== 1) {
      throw new Error(
        'Email accepted but tracking update failed'
      );
    }

    return res.status(200).send(page(`
      <h2>Voucher email submitted</h2>
      <p>Voucher
      <strong>${escapeHtml(reference)}</strong>
      has been accepted by the email service.</p>
      <p>Sent to:
      ${escapeHtml(v.buyer_email)}</p>
      <p>Delivery may take some time.</p>
      <p><a href="/api/gift-voucher-admin">
      Return to dashboard</a></p>
    `));

  } catch (error) {
    console.error(
      'Voucher email processing error:',
      error.code || error.message
    );

    // Keep the claim locked because the
    // email outcome may be uncertain.
    // Do not automatically send again.
    return res.status(500).send(page(`
      <h2>Email needs checking</h2>
      <p>The voucher email may or may not
      have been accepted.</p>
      <p>Check Resend's email logs before
      attempting any further action.</p>
      <p><a href="/api/gift-voucher-admin">
      Return to dashboard</a></p>
    `));

  } finally {
    await pool.end();
  }
}
