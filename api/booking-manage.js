
import pg from 'pg';
import { createHash, timingSafeEqual } from 'node:crypto';
import { Resend } from 'resend';

const { Pool } = pg;
const resend = process.env.RESEND_API_KEY
  ? new Resend(process.env.RESEND_API_KEY) : null;

const FROM = 'Welham Nature Retreat <bookings@welhamlakenature.co.uk>';
const OWNER = 'welhamlake@live.co.uk';
const ACTIVE = ['pending', 'approved', 'confirmed', 'paid'];

const BLOCK_NAMES = {
  cabin: ['cabin', 'Luxury Cabin', 'cabin_hide', 'Luxury Cabin Wildlife Hide'],
  cabin_hide: ['cabin', 'Luxury Cabin', 'cabin_hide', 'Luxury Cabin Wildlife Hide'],
  hide: ['hide', 'Separate Wildlife Hide', 'Woodland Wildlife Pond Hide'],
  island: ['island', 'Island Glamping', 'island_hides', 'Island Wildlife Hides'],
  island_hides: ['island', 'Island Glamping', 'island_hides', 'Island Wildlife Hides']
};

function passwordMatches(input, expected) {
  if (typeof input !== 'string' || !expected) return false;
  const a = createHash('sha256').update(input).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;',
    '"': '&quot;', "'": '&#39;'
  })[c]);
}

function page(title, message) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)}</title>
<style>
body{font:16px Arial,sans-serif;background:#f3f5f1;color:#243328;padding:20px}
main{max-width:550px;margin:40px auto;background:white;padding:25px;border-radius:12px}
a{display:inline-block;background:#234735;color:white;padding:12px 18px;border-radius:8px;text-decoration:none}
</style></head><body><main>
<h2>${escapeHtml(title)}</h2>
<p>${escapeHtml(message)}</p>
<a href="/api/calendar">Return to calendar</a>
</main></body></html>`;
}

function dateOnly(value) {
  if (!value) return '';
  return value instanceof Date
    ? value.toISOString().slice(0, 10)
    : String(value).slice(0, 10);
}

function addDays(value, days) {
  const d = new Date(value + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function bookingRange(type, start, end) {
  if (type === 'hide')
    return { start, end: addDays(end || start, 1) };

  if (['island_hides', 'cabin_hide'].includes(type))
    return { start, end: addDays(start, 1) };

  return {
    start,
    end: ['island', 'cabin'].includes(type)
      ? addDays(end, 1) : end
  };
}

function overlaps(a, b) {
  return a.start < b.end && b.start < a.end;
}

function isIsland(type) {
  return ['island', 'island_hides'].includes(type);
}

function isCabin(type) {
  return ['cabin', 'cabin_hide'].includes(type);
}

function bookingConflict(request, existing) {
  const type = String(existing.type || '');

  const related = request.type === type ||
    (isIsland(request.type) && isIsland(type)) ||
    (isCabin(request.type) && isCabin(type));

  if (!related) return false;

  const start = dateOnly(existing.start_date);
  if (!start) return false;

  const end = dateOnly(existing.end_date) || start;

  if (!overlaps(
    request.range,
    bookingRange(type, start, end)
  )) return false;

  if (isIsland(request.type) || isCabin(request.type))
    return true;

  const session = String(existing.session || '');

  return !session ||
    session === 'all' ||
    session === request.session;
}

function blockConflict(request, block) {
  if (!(BLOCK_NAMES[request.type] || [])
    .includes(String(block.experience || '')))
    return false;

  const start = dateOnly(block.start_date);
  const end = dateOnly(block.end_date);

  if (!start || !end ||
      !overlaps(request.range, {
        start,
        end: addDays(end, 1)
      })) return false;

  if (isIsland(request.type) || isCabin(request.type))
    return true;

  const session = String(block.session || 'all');

  return session === 'all' ||
    session === request.session;
}

async function sendPaymentEmail(booking) {
  if (!resend)
    throw new Error('Email service unavailable');

  if (!process.env.BANK_ACCOUNT_NAME ||
      !process.env.BANK_SORT_CODE ||
      !process.env.BANK_ACCOUNT_NUMBER) {
    throw new Error('Bank details not configured');
  }

  if (!booking.email)
    throw new Error('Guest email missing');

  const deadline = new Date(booking.payment_due_at)
    .toLocaleString('en-GB', {
      timeZone: 'Europe/London',
      dateStyle: 'full',
      timeStyle: 'short'
    });

  const text = [
    `Hello ${booking.guest_name},`,
    '',
    'Your Welham Nature Retreat booking has been approved.',
    '',
    `Booking reference: ${booking.request_reference}`,
    `Total to pay: £${(Number(booking.total_pence) / 100).toFixed(2)}`,
    '',
    'Please make a bank transfer using:',
    `Account name: ${process.env.BANK_ACCOUNT_NAME}`,
    `Sort code: ${process.env.BANK_SORT_CODE}`,
    `Account number: ${process.env.BANK_ACCOUNT_NUMBER}`,
    `Payment reference: ${booking.request_reference}`,
    '',
    `Payment deadline: ${deadline} (UK time)`,
    '',
    'Please pay within 24 hours of approval.',
    'Your booking is not confirmed until payment has been verified.',
    '',
    'Thank you,',
    'Welham Nature Retreat'
  ].join('\n');

  const sent = await resend.emails.send({
    from: FROM,
    to: [booking.email],
    subject: `Payment instructions - ${booking.request_reference}`,
    text
  });

  if (sent.error)
    throw new Error(
      sent.error.message || 'Resend rejected payment email'
    );
}

async function sendCancellationEmails(booking) {
  const result = {
    guest: false,
    owner: false,
    errors: []
  };

  if (!resend) {
    result.errors.push('Email service is not configured');
    return result;
  }

  const reference = String(booking.request_reference);
  const name = String(booking.guest_name || 'Guest');
  const type = String(
    booking.type || 'Accommodation or wildlife hide'
  );

  const dates =
    `${dateOnly(booking.start_date)} to ` +
    `${dateOnly(booking.end_date || booking.start_date)}`;

  const paid =
    String(booking.payment_status || '').toLowerCase()
      === 'paid';

  const subject = `Booking cancelled - ${reference}`;

  const guestText = [
    `Hello ${name},`,
    '',
    'This email confirms that your Welham Nature Retreat booking has been cancelled.',
    '',
    `Booking reference: ${reference}`,
    `Experience: ${type}`,
    `Dates: ${dates}`,
    ...(booking.session
      ? [`Session: ${booking.session}`]
      : []),
    '',
    paid
      ? 'Your payment record remains on file. Any applicable refund will be handled separately; this email does not confirm a refund.'
      : 'No refund is confirmed or processed by this email.',
    '',
    'If you have any questions, please reply to this email.',
    '',
    'Welham Nature Retreat'
  ].join('\n');

  const ownerText = [
    'A booking was cancelled in the Welham Nature Retreat owner calendar.',
    '',
    `Guest: ${name}`,
    `Guest email: ${booking.email || '(missing)'}`,
    `Booking reference: ${reference}`,
    `Experience: ${type}`,
    `Dates: ${dates}`,
    `Payment status: ${booking.payment_status || 'unknown'}`,
    '',
    'Check any refund arrangements separately.'
  ].join('\n');

  if (booking.email) {
    try {
      const sent = await resend.emails.send({
        from: FROM,
        to: [booking.email],
        subject,
        text: guestText
      });

      if (sent.error)
        throw new Error(
          sent.error.message || 'Resend rejected guest email'
        );

      result.guest = true;
    } catch (err) {
      console.error(
        'Guest cancellation email failed:',
        err.message
      );
      result.errors.push('guest email');
    }
  } else {
    result.errors.push('guest email address missing');
  }

  try {
    const sent = await resend.emails.send({
      from: FROM,
      to: [OWNER],
      subject: `Owner copy: ${subject}`,
      text: ownerText
    });

    if (sent.error)
      throw new Error(
        sent.error.message || 'Resend rejected owner email'
      );

    result.owner = true;
  } catch (err) {
    console.error(
      'Owner cancellation email failed:',
      err.message
    );
    result.errors.push('owner email');
  }

  return result;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');

  if (req.method !== 'POST') {
    return res.status(405).send(page(
      'Action unavailable',
      'This action must be submitted from your owner calendar.'
    ));
  }

  const body = typeof req.body === 'string'
    ? Object.fromEntries(new URLSearchParams(req.body))
    : req.body || {};

  if (!passwordMatches(
    body.password,
    process.env.BOOKING_ADMIN_PASSWORD
  )) {
    return res.status(403).send(page(
      'Incorrect password',
      'No changes were made.'
    ));
  }

  const action = String(body.action || '');
  const reference = String(body.request_reference || '');

  if (
    ![
      'approve_booking',
      'decline_booking',
      'mark_paid',
      'release_booking',
      'cancel_booking'
    ].includes(action) ||
    !/^[A-Za-z0-9_-]{1,100}$/.test(reference)
  ) {
    return res.status(400).send(page(
      'Invalid booking action',
      'No changes were made.'
    ));
  }

  if (!process.env.DATABASE_URL) {
    return res.status(503).send(page(
      'Database unavailable',
      'Please try again later.'
    ));
  }

  const pool = new Pool({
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

  let client;
  let inTransaction = false;

  try {
    client = await pool.connect();
    await client.query('BEGIN');
    inTransaction = true;

    if (action === 'approve_booking') {
      await client.query(
        'SELECT pg_advisory_xact_lock(918273645)'
      );
    }

    const result = await client.query(`
      SELECT id, request_reference, guest_name, email,
             type, start_date, end_date, session,
             status, payment_status, payment_due_at,
             expires_at, total_pence
      FROM public.bookings
      WHERE request_reference = $1
      FOR UPDATE
    `, [reference]);

    if (result.rowCount !== 1) {
      await client.query('ROLLBACK');
      inTransaction = false;

      return res.status(409).send(page(
        'Booking not found or ambiguous',
        'No changes were made.'
      ));
    }

    const booking = result.rows[0];
    const status =
      String(booking.status || '').toLowerCase();

    const payment =
      String(booking.payment_status || '').toLowerCase();

    if (
      action === 'approve_booking' ||
      action === 'decline_booking'
    ) {
      if (
        status !== 'pending' ||
        payment === 'paid' ||
        !booking.expires_at ||
        new Date(booking.expires_at).getTime()
          <= Date.now()
      ) {
        await client.query('ROLLBACK');
        inTransaction = false;

        return res.status(409).send(page(
          'Request cannot be processed',
          'Only unexpired pending requests can be approved or declined. No changes were made.'
        ));
      }

      if (action === 'approve_booking') {
        const type = String(booking.type || '');
        const start = dateOnly(booking.start_date);
        const end =
          dateOnly(booking.end_date) || start;

        const request = {
          type,
          session: String(booking.session || ''),
          range: bookingRange(type, start, end)
        };

        const blockResult = await client.query(`
          SELECT experience, start_date, end_date,
                 session
          FROM public.blocked_dates
          WHERE end_date >= $1::date
            AND start_date < $2::date
        `, [
          request.range.start,
          request.range.end
        ]);

        if (blockResult.rows.some(
          block => blockConflict(request, block)
        )) {
          await client.query('ROLLBACK');
          inTransaction = false;

          return res.status(409).send(page(
            'Dates blocked',
            'These dates have a manual block. No changes were made.'
          ));
        }

        const others = await client.query(`
          SELECT id, type, start_date, end_date,
                 session, status, expires_at
          FROM public.bookings
          WHERE id <> $1
            AND status = ANY($2::text[])
            AND start_date < $3::date
            AND (
              end_date IS NULL OR
              end_date >= $4::date
            )
        `, [
          booking.id,
          ACTIVE,
          request.range.end,
          addDays(request.range.start, -1)
        ]);

        const conflict = others.rows.some(other => {
          if (
            other.status === 'pending' &&
            other.expires_at &&
            new Date(other.expires_at).getTime()
              <= Date.now()
          ) return false;

          return bookingConflict(request, other);
        });

        if (conflict) {
          await client.query('ROLLBACK');
          inTransaction = false;

          return res.status(409).send(page(
            'Dates already reserved',
            'Another active booking overlaps these dates. No changes were made.'
          ));
        }

        if (
          !resend ||
          !process.env.BANK_ACCOUNT_NAME ||
          !process.env.BANK_SORT_CODE ||
          !process.env.BANK_ACCOUNT_NUMBER ||
          !booking.email
        ) {
          await client.query('ROLLBACK');
          inTransaction = false;

          return res.status(503).send(page(
            'Payment email unavailable',
            'Email or bank details are not configured. Booking remains pending.'
          ));
        }

        const updated = await client.query(`
          UPDATE public.bookings
          SET status = 'approved',
              approved_at = NOW(),
              payment_due_at =
                NOW() + INTERVAL '24 hours'
          WHERE id = $1
            AND status = 'pending'
            AND expires_at > NOW()
          RETURNING request_reference, guest_name,
                    email, total_pence, payment_due_at
        `, [booking.id]);

        if (updated.rowCount !== 1) {
          await client.query('ROLLBACK');
          inTransaction = false;

          return res.status(409).send(page(
            'Request expired',
            'No changes were made.'
          ));
        }

        await client.query('COMMIT');
        inTransaction = false;

        try {
          await sendPaymentEmail(updated.rows[0]);

          await client.query(`
            UPDATE public.bookings
            SET email_payment_sent_at = NOW()
            WHERE id = $1
          `, [booking.id]);

          return res.status(200).send(page(
            'Booking approved',
            `Booking ${reference} is approved. Payment instructions were accepted by the email provider. The guest has 24 hours to pay.`
          ));
        } catch (err) {
          console.error(
            'Booking payment email failed:',
            err.message
          );

          return res.status(200).send(page(
            'Booking approved - check email',
            `Booking ${reference} was approved, but payment email delivery could not be confirmed. Do not approve again. Check Resend and contact the guest if needed.`
          ));
        }
      }

      await client.query(`
        UPDATE public.bookings
        SET status = 'declined'
        WHERE id = $1
      `, [booking.id]);

      await client.query('COMMIT');
      inTransaction = false;

      return res.status(200).send(page(
        'Booking declined',
        `Booking ${reference} was declined and its dates released. The guest has not been emailed.`
      ));
    }

    if (action === 'cancel_booking') {
      if (![
        'pending',
        'approved',
        'confirmed'
      ].includes(status)) {
        await client.query('ROLLBACK');
        inTransaction = false;

        return res.status(409).send(page(
          'Booking cannot be cancelled',
          'This booking is already cancelled or inactive. No additional email was sent.'
        ));
      }

      await client.query(`
        UPDATE public.bookings
        SET status = 'cancelled'
        WHERE id = $1
      `, [booking.id]);

      await client.query('COMMIT');
      inTransaction = false;

      const sent = await sendCancellationEmails(booking);

      return res.status(200).send(page(
        'Booking cancelled',
        `Booking ${reference} has been cancelled. Its dates should now be released. Guest email: ${sent.guest ? 'accepted by email provider' : 'NOT sent'}. Owner email: ${sent.owner ? 'accepted by email provider' : 'NOT sent'}.${sent.errors.length ? ' Please check the missing emails manually; do not cancel the booking again.' : ''} Any refund must be handled separately.`
      ));
    }

    if (action === 'mark_paid') {
      if (status !== 'approved' || payment === 'paid') {
        await client.query('ROLLBACK');
        inTransaction = false;

        return res.status(409).send(page(
          'Booking cannot be marked paid',
          'Only approved, unpaid bookings can be confirmed.'
        ));
      }

      await client.query(`
        UPDATE public.bookings
        SET payment_status = 'paid',
            status = 'confirmed'
        WHERE id = $1
      `, [booking.id]);

      await client.query('COMMIT');
      inTransaction = false;

      return res.status(200).send(page(
        'Payment recorded',
        `Booking ${reference} has been marked as paid and confirmed.`
      ));
    }

    if (
      status !== 'approved' ||
      payment === 'paid' ||
      !booking.payment_due_at ||
      new Date(booking.payment_due_at).getTime()
        > Date.now()
    ) {
      await client.query('ROLLBACK');
      inTransaction = false;

      return res.status(409).send(page(
        'Booking cannot be released',
        'Only approved, unpaid bookings past their payment deadline can be released.'
      ));
    }

    await client.query(`
      UPDATE public.bookings
      SET status = 'cancelled'
      WHERE id = $1
    `, [booking.id]);

    await client.query('COMMIT');
    inTransaction = false;

    return res.status(200).send(page(
      'Booking released',
      `Booking ${reference} has been cancelled and its dates released. No cancellation email was sent for an automatic payment-deadline release.`
    ));

  } catch (error) {
    if (client && inTransaction) {
      await client.query('ROLLBACK').catch(() => {});
    }

    console.error(
      'Booking management error:',
      error.code || error.message
    );

    if (['23505', '23P01'].includes(error.code)) {
      return res.status(409).send(page(
        'Dates already booked',
        'The selected dates are no longer available. No approval was completed.'
      ));
    }

    return res.status(500).send(page(
      'Unable to complete action',
      'Please check the calendar before retrying. If the booking status changed, do not repeat the action.'
    ));
  } finally {
    if (client) client.release();
    await pool.end();
  }
}
