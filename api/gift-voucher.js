
import { Resend } from 'resend';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const { Pool } = pg;

const vouchers = {
  'Wildlife Hide - One Person - £75': 75,
  'Wildlife Hide - Two People - £100': 100,
  'Luxury Cabin - Two Nights - £600': 600,
  'Monetary Voucher - £50': 50,
  'Monetary Voucher - £100': 100,
  'Monetary Voucher - £200': 200
};

const FROM =
  'Welham Nature Retreat <bookings@welhamlakenature.co.uk>';

const OWNER_EMAIL = 'welhamlake@live.co.uk';

function clean(value, max = 200) {
  return typeof value === 'string'
    ? value
        .replace(/[\r\n\x00-\x1f\x7f]/g, ' ')
        .trim()
        .slice(0, max)
    : '';
}

function formatDeadline(date) {
  return new Date(date).toLocaleString('en-GB', {
    timeZone: 'Europe/London',
    dateStyle: 'full',
    timeStyle: 'short'
  });
}

function getBody(req) {
  if (typeof req.body === 'string') {
    try {
      return JSON.parse(req.body);
    } catch {
      return Object.fromEntries(
        new URLSearchParams(req.body)
      );
    }
  }
  return req.body || {};
}

async function recordEmailStatus(
  pool,
  reference,
  kind,
  success
) {
  const column = kind === 'payment'
    ? 'payment_email_status'
    : 'voucher_email_status';

  const dateColumn = kind === 'payment'
    ? 'payment_email_sent_at'
    : 'voucher_email_sent_at';

  await pool.query(
    `UPDATE public.gift_vouchers
     SET ${column} = $1,
         ${dateColumn} =
           CASE WHEN $2 THEN NOW()
                ELSE ${dateColumn} END
     WHERE reference = $3`,
    [
      success ? 'submitted' : 'failed',
      success,
      reference
    ]
  );
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method !== 'POST') {
    return res.status(405).json({
      error: 'Method not allowed'
    });
  }

  const required = [
    'DATABASE_URL',
    'RESEND_API_KEY',
    'BANK_ACCOUNT_NAME',
    'BANK_SORT_CODE',
    'BANK_ACCOUNT_NUMBER'
  ];

  if (required.some(key => !process.env[key])) {
    console.error(
      'Voucher configuration incomplete'
    );

    return res.status(503).json({
      error: 'Voucher service temporarily unavailable.'
    });
  }

  const body = getBody(req);

  const voucher = clean(body.voucher);
  const buyer = clean(body.buyer);
  const email = clean(body.email, 254);
  const recipient = clean(body.recipient);
  const message = clean(body.message, 500);

  if (
    !Object.hasOwn(vouchers, voucher) ||
    !buyer ||
    !recipient ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
  ) {
    return res.status(400).json({
      error: 'Please check your voucher details.'
    });
  }

  const reference =
    'WGV-' + randomUUID().slice(0, 8).toUpperCase();

  const amount = vouchers[voucher];

  const deadline = new Date(
    Date.now() + 48 * 60 * 60 * 1000
  );

  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: {
      rejectUnauthorized: true,
      ...(process.env.SUPABASE_CA_CERT
        ? { ca: process.env.SUPABASE_CA_CERT }
        : {})
    },
    connectionTimeoutMillis: 5000,
    max: 1
  });

  let saved = false;
  let paymentEmailSubmitted = false;
  let ownerEmailSubmitted = false;

  try {
    // Save the request before sending emails.
    await pool.query(
      `INSERT INTO public.gift_vouchers (
        reference,
        voucher_type,
        amount,
        buyer_name,
        buyer_email,
        recipient_name,
        personal_message,
        status,
        payment_status,
        payment_due_at,
        payment_email_status,
        voucher_email_status
      ) VALUES (
        $1,$2,$3,$4,$5,$6,$7,
        'pending','awaiting',$8,
        'pending','not_sent'
      )`,
      [
        reference,
        voucher,
        amount,
        buyer,
        email,
        recipient,
        message,
        deadline.toISOString()
      ]
    );

    saved = true;

    const resend = new Resend(
      process.env.RESEND_API_KEY
    );

    const paymentText = [
      `Hello ${buyer},`,
      '',
      'Thank you for requesting a gift voucher',
      'from Welham Lake Nature Retreat.',
      '',
      `Voucher: ${voucher}`,
      `Recipient: ${recipient}`,
      `Amount to pay: £${amount.toFixed(2)}`,
      `Voucher reference: ${reference}`,
      '',
      'Please make a bank transfer to:',
      '',
      `Account name: ${process.env.BANK_ACCOUNT_NAME}`,
      `Sort code: ${process.env.BANK_SORT_CODE}`,
      `Account number: ${process.env.BANK_ACCOUNT_NUMBER}`,
      '',
      `Payment reference: ${reference}`,
      '',
      'PAYMENT DEADLINE',
      formatDeadline(deadline),
      '(UK time)',
      '',
      'Please pay within 48 hours.',
      '',
      'Your gift voucher will be issued',
      'after we have verified your payment.',
      '',
      'If you have already paid, please',
      'do not make a second payment.',
      '',
      'Thank you,',
      'Welham Lake Nature Retreat',
      'https://www.welhamlakenature.co.uk'
    ].join('\n');

    const ownerText = [
      'NEW WELHAM LAKE GIFT VOUCHER REQUEST',
      '',
      `Reference: ${reference}`,
      `Voucher: ${voucher}`,
      `Amount: £${amount.toFixed(2)}`,
      '',
      `Customer: ${buyer}`,
      `Customer email: ${email}`,
      `Recipient: ${recipient}`,
      `Personal message: ${message || 'None'}`,
      '',
      `Payment deadline: ${formatDeadline(deadline)}`,
      '',
      'STATUS: REQUEST ONLY - NOT PAID',
      '',
      'Check your bank before marking',
      'this voucher as paid.',
      '',
      'Voucher management:',
      'https://welham-nature-retreat.vercel.app/api/gift-voucher-admin'
    ].join('\n');

    // Customer payment instructions.
    try {
      const result = await resend.emails.send({
        from: FROM,
        to: [email],
        replyTo: OWNER_EMAIL,
        subject:
          `Welham Lake voucher payment - ${reference}`,
        text: paymentText
      });

      if (result.error || !result.data?.id) {
        throw new Error('Payment email not accepted');
      }

      paymentEmailSubmitted = true;

    } catch (error) {
      console.error(
        'Voucher payment email error:',
        error.message
      );
    }

    // Record customer email result.
    try {
      await recordEmailStatus(
        pool,
        reference,
        'payment',
        paymentEmailSubmitted
      );
    } catch (error) {
      console.error(
        'Payment email status update failed:',
        error.message
      );
    }

    // Owner notification.
    try {
      const result = await resend.emails.send({
        from: FROM,
        to: [OWNER_EMAIL],
        replyTo: email,
        subject:
          `Gift voucher request - ${reference}`,
        text: ownerText
      });

      if (result.error || !result.data?.id) {
        throw new Error('Owner email not accepted');
      }

      ownerEmailSubmitted = true;

    } catch (error) {
      console.error(
        'Voucher owner notification error:',
        error.message
      );
    }

    if (!ownerEmailSubmitted) {
      console.error(
        'Owner notification requires attention:',
        reference
      );
    }

    return res.status(200).json({
      success: true,
      reference,
      payment_deadline: deadline.toISOString(),
      payment_email_submitted:
        paymentEmailSubmitted,
      message: paymentEmailSubmitted
        ? 'Your voucher request has been received. Payment instructions have been submitted by email. Please check your inbox and spam folder.'
        : 'Your voucher request has been recorded, but payment instructions could not be emailed. Please contact Welham Lake and quote your reference. Do not submit another request.'
    });

  } catch (error) {
    console.error(
      'Voucher request failed:',
      error.code || error.message
    );

    return res.status(500).json({
      error: saved
        ? 'Your request was recorded but could not be fully processed. Please contact Welham Lake before submitting again.'
        : 'Unable to record your voucher request. Please contact Welham Lake if the problem continues.',
      ...(saved ? { reference } : {})
    });

  } finally {
    await pool.end();
  }
}
