-- yeobo.expire_stale_holds() runs every minute and was scanning every booking.
-- Only unpaid holds can match, so index just those; the index stays near-empty.
create index if not exists bookings_hold_expiry_idx
  on yeobo.bookings (hold_expires_at)
  where status = 'awaiting_payment';
