
import pg from 'pg';
import {
  createHash,
  timingSafeEqual
} from 'node:crypto';
import sendVoucherEmail from './gift-voucher-email.js';

const { Pool } = pg;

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
<title>Welham Gift Voucher Management</title>
<style>
*{box-sizing:border-box}
body{
  margin:0;
  background:#f3f5f1;
  color:#243328;
  font:15px Arial,sans-serif
}
header{
  background:#234735;
  color:white;
  padding:20px
}
header h1{margin:0;font-size:23px}
main{max-width:900px;margin:auto;padding:12px}
.panel{
  background:white;
  border-radius:12px;
  padding:16px;
  margin:12px 0
}
input,button{
  font:inherit;
  padding:12px;
  border-radius:8px
}
input{
  width:100%;
  border:1px solid #aaa;
  margin:8px 0
}
button{
  background:#234735;
  color:white;
  border:0;
  font-weight:bold;
  cursor:pointer
}
.login button{width:100%}
.voucher{
  border:1px solid #ddd;
  border-radius:10px;
  padding:15px;
  margin:12px 0;
  overflow-wrap:anywhere
}
.voucher p{margin:7px 0}
.status{font-weight:bold}
.pending{color:#a16b00}
.paid{color:#16713b}
.redeemed{color:#555}
form.actionForm{
  border-top:1px solid #ddd;
  margin-top:14px;
  padding-top:12px
}
form.actionForm label{
  display:block;
  font-weight:bold
}
form.actionForm button{margin:5px 0}
.message{
  padding:12px;
  background:#e7f2e9;
  border-radius:8px
}
.error{background:#fff0ed}
small{color:#627064}
a{color:#234735}
</style>
</head>
<body>
<header>
<h1>Welham Nature Retreat</h1>
Gift Voucher Management
</header>
<main>${content}</main>
</body>
</html>`;
}

function login(message = '') {
  return page(`
<div class="panel login">
<h2>Owner Login</h2>
${message}
<form method="POST"
action="/api/gift-voucher-admin">
<label for="password">Owner password</label>
<input id="password" name="password"
type="password"
autocomplete="current-password" required>
<button type="submit">
Open Gift Vouchers
</button>
</form>
</div>`);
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

function dateText(value) {
  if (!value) return '—';

  return new Date(value).toLocaleString(
    'en-GB',
    {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: 'Europe/London'
    }
  );
}

function actionForm(v, action, label, warning) {
  const ref = escapeHtml(v.reference);

  return `
<form class="actionForm" method="POST"
action="/api/gift-voucher-admin"
onsubmit="return confirm(${JSON.stringify(warning)})">
<input type="hidden" name="action"
value="${escapeHtml(action)}">
<input type="hidden" name="reference"
value="${ref}">
<label>
Owner password to ${escapeHtml(label.toLowerCase())}
</label>
<input name="password" type="password"
autocomplete="current-password" required>
<button type="submit">
${escapeHtml(label)}
</button>
</form>`;
}

function emailForm(v) {
  return `
<form class="actionForm"
method="POST"
action="/api/gift-voucher-email"
onsubmit="return confirm('Send this voucher email to the purchaser?')">
<input type="hidden" name="reference"
value="${escapeHtml(v.reference)}">
<label>Owner password to email voucher</label>
<input type="password" name="password"
autocomplete="current-password" required>
<button type="submit">Email Voucher</button>
</form>`;
}

function voucherCard(v) {
  const status = String(
    v.status || 'pending'
  ).toLowerCase();

  const payment = String(
    v.payment_status || 'awaiting'
  ).toLowerCase();

  const emailStatus = String(
    v.voucher_email_status || 'not_sent'
  ).toLowerCase();

  const emailSubmitted = Boolean(
    v.voucher_email_sent_at
  );

  const emailClaimed = Boolean(
    v.voucher_email_claim_token
  );

  let actions = '';

  if (
    status === 'pending' &&
    payment === 'awaiting'
  ) {
    actions += `
<form class="actionForm"
method="POST"
action="/api/gift-voucher-print">
<input type="hidden" name="reference"
value="${escapeHtml(v.reference)}">
<input type="hidden" name="preview"
value="yes">
<label>Owner password to preview voucher</label>
<input type="password" name="password"
autocomplete="current-password" required>
<button type="submit">
Preview Voucher
</button>
</form>`;

    actions += actionForm(
      v,
      'mark_paid',
      'Mark as Paid & Issue Voucher',
      'Have you verified the bank transfer? This will issue the voucher and attempt to email the purchaser.'
    );
  }

  // Supports vouchers already marked paid
  // under the previous dashboard.
  if (
    status === 'pending' &&
    payment === 'paid'
  ) {
    actions += actionForm(
      v,
      'issue',
      'Issue & Email Voucher',
      'Issue this paid voucher and email the purchaser?'
    );
  }

  if (status === 'issued') {
    actions += actionForm(
      v,
      'redeem',
      'Mark as Redeemed',
      'Has this voucher been used?'
    );
  }

  // Only show the manual email button
  // if no submission or claim exists.
  if (
    status === 'issued' &&
    payment === 'paid' &&
    !emailSubmitted &&
    !emailClaimed &&
    (
      emailStatus === 'not_sent' ||
      emailStatus === 'failed'
    )
  ) {
    actions += emailForm(v);
  }

  let emailNote = '';

  if (emailSubmitted) {
    emailNote =
      'Submitted to email provider. Check Resend for delivery.';
  } else if (
    emailClaimed ||
    emailStatus === 'processing'
  ) {
    emailNote =
      'Email processing or outcome uncertain. Check Resend before retrying.';
  } else if (
    emailStatus === 'failed'
  ) {
    emailNote =
      'Email failed. Check Resend before retrying.';
  } else {
    emailNote = 'Not submitted';
  }

  const deadline = v.payment_due_at
    ? dateText(v.payment_due_at)
    : 'Not set (older request)';

  return `
<div class="voucher">
<h3>${escapeHtml(v.reference)}</h3>
<p><strong>Voucher:</strong>
${escapeHtml(v.voucher_type)}</p>
<p><strong>Value:</strong>
£${escapeHtml(Number(v.amount).toFixed(2))}</p>
<p><strong>Buyer:</strong>
${escapeHtml(v.buyer_name)}</p>
<p><strong>Email:</strong>
${escapeHtml(v.buyer_email)}</p>
<p><strong>Recipient:</strong>
${escapeHtml(v.recipient_name)}</p>
<p><strong>Message:</strong>
${escapeHtml(v.personal_message || 'None')}</p>
<p><strong>Requested:</strong>
${escapeHtml(dateText(v.created_at))}</p>
<p><strong>Payment deadline:</strong>
${escapeHtml(deadline)}</p>
<p class="status">
Payment: ${escapeHtml(payment)}
</p>
<p class="status">
Status: ${escapeHtml(status)}
</p>
<p><strong>Issued:</strong>
${escapeHtml(dateText(v.issued_at))}</p>
<p><strong>Expires:</strong>
${escapeHtml(dateText(v.expires_at))}</p>
<p><strong>Redeemed:</strong>
${escapeHtml(dateText(v.redeemed_at))}</p>
<p><strong>Voucher email:</strong>
${escapeHtml(emailNote)}</p>
<p><strong>Email submitted:</strong>
${escapeHtml(dateText(v.voucher_email_sent_at))}</p>
${actions}
</div>`;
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

  if (req.method === 'GET') {
    return res.status(200).send(login());
  }

  if (req.method !== 'POST') {
    return res.status(405).send(
      page('Method not allowed')
    );
  }

  const body = typeof req.body === 'string'
    ? Object.fromEntries(
        new URLSearchParams(req.body)
      )
    : req.body || {};

  if (!passwordMatches(
    body.password,
    process.env.BOOKING_ADMIN_PASSWORD
  )) {
    return res.status(403).send(login(
      '<p class="message error">Incorrect owner password.</p>'
    ));
  }

  if (!process.env.DATABASE_URL) {
    return res.status(503).send(
      page('Database unavailable')
    );
  }

  const pool = connection();

  try {
    const reference = String(
      body.reference || ''
    );

    const action = String(
      body.action || ''
    );

    let shouldEmail = false;

    if (action) {
      if (!/^WGV-[A-F0-9]{8}$/.test(reference)) {
        return res.status(400).send(
          page('Invalid voucher reference.')
        );
      }

      let result;

      if (action === 'mark_paid') {
        // One atomic update:
        // confirm payment and issue the voucher.
        result = await pool.query(`
          UPDATE public.gift_vouchers
          SET payment_status='paid',
              status='issued',
              issued_at=NOW(),
              expires_at=
                NOW() + INTERVAL '12 months'
          WHERE reference=$1
            AND status='pending'
            AND payment_status='awaiting'
          RETURNING reference
        `, [reference]);

        shouldEmail = true;

      } else if (action === 'issue') {
        // Handles older vouchers which were
        // marked paid but not yet issued.
        result = await pool.query(`
          UPDATE public.gift_vouchers
          SET status='issued',
              issued_at=NOW(),
              expires_at=
                NOW() + INTERVAL '12 months'
          WHERE reference=$1
            AND status='pending'
            AND payment_status='paid'
          RETURNING reference
        `, [reference]);

        shouldEmail = true;

      } else if (action === 'redeem') {
        result = await pool.query(`
          UPDATE public.gift_vouchers
          SET status='redeemed',
              redeemed_at=NOW()
          WHERE reference=$1
            AND status='issued'
            AND payment_status='paid'
            AND (
              expires_at IS NULL
              OR expires_at >= NOW()
            )
          RETURNING reference
        `, [reference]);

      } else {
        return res.status(400).send(
          page('Unknown action.')
        );
      }

      if (result.rowCount !== 1) {
        return res.status(409).send(page(`
<div class="panel">
<p class="message error">
Voucher could not be updated.
Check its current status.
</p>
<a href="/api/gift-voucher-admin">
Return to login
</a>
</div>`));
      }

      if (shouldEmail) {
        // Reuse the existing protected email
        // handler and its atomic claim logic.
        // Payment and issuance remain saved
        // even if email submission fails.
        return await sendVoucherEmail(
          {
            ...req,
            method: 'POST',
            body: {
              password: body.password,
              reference
            }
          },
          res
        );
      }
    }

    const result = await pool.query(`
      SELECT
        reference,
        voucher_type,
        amount,
        buyer_name,
        buyer_email,
        recipient_name,
        personal_message,
        status,
        payment_status,
        created_at,
        issued_at,
        expires_at,
        redeemed_at,
        payment_due_at,
        voucher_email_status,
        voucher_email_sent_at,
        voucher_email_claim_token
      FROM public.gift_vouchers
      ORDER BY created_at DESC
      LIMIT 500
    `);

    const cards = result.rows
      .map(voucherCard)
      .join('');

    return res.status(200).send(page(`
<div class="panel">
<h2>Gift Voucher Requests</h2>
<p>${result.rows.length} voucher record(s)</p>
<p><small>
Only confirm payment after checking
your bank account.
Mark as Paid now issues the voucher
and attempts to email the purchaser.
Voucher validity is 12 months from issue.
Email submission does not guarantee delivery.
</small></p>
</div>
<div class="panel">
${cards || '<p>No gift voucher requests yet.</p>'}
</div>
<p>
<a href="/api/calendar">
Owner Booking Calendar
</a>
</p>`));

  } catch (error) {
    console.error(
      'Gift voucher admin error:',
      error.code || error.message
    );

    return res.status(500).send(page(`
<div class="panel">
<p class="message error">
Unable to load or update vouchers.
Check the dashboard before repeating
any action.
</p>
</div>`));

  } finally {
    await pool.end();
  }
}
