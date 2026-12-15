def upgrade(conn):
    # Replace the NOT NULL column in place so narration IDs and their
    # dependent watchers, deliveries and cleanup trigger stay intact.
    conn.execute("drop index idx_narrations_requester_created")
    conn.execute(
        "alter table narrations add column requester integer references api_keys(id)"
    )
    conn.execute("update narrations set requester = requested_by_key_id")
    conn.execute("alter table narrations drop column requested_by_key_id")
    conn.execute("alter table narrations rename column requester to requested_by_key_id")
    conn.execute(
        "create index idx_narrations_requester_created "
        "on narrations(requested_by_key_id, created_at)"
    )

    # Keep short-lived guest quota data separate from permanent recordings.
    conn.execute(
        """
        create table guest_narration_events (
            source_ip text not null,
            created_at text not null
        )
        """
    )
    conn.execute(
        "create index idx_guest_narration_events_ip on guest_narration_events(source_ip, created_at)"
    )
    conn.execute(
        "create index idx_guest_narration_events_time on guest_narration_events(created_at)"
    )

    # Tickets identify a signing key, never an IP address. Preserve active
    # tickets by retaining the original numeric IDs and signing keys.
    conn.execute("alter table audio_link_limits rename to account_audio_limits")
    conn.execute(
        """
        create table audio_link_limits (
            id integer primary key,
            api_key_id integer unique references api_keys(id) on delete cascade,
            source_ip text unique,
            signing_key blob not null,
            window_start integer not null,
            issued integer not null,
            check ((api_key_id is null) != (source_ip is null))
        )
        """
    )
    conn.execute(
        """
        insert into audio_link_limits (id, api_key_id, signing_key, window_start, issued)
        select api_key_id, api_key_id, signing_key, window_start, issued
        from account_audio_limits
        """
    )
    conn.execute("drop table account_audio_limits")
    conn.execute(
        "create index idx_guest_audio_windows on audio_link_limits(window_start) "
        "where source_ip is not null"
    )
    if conn.execute("pragma foreign_key_check").fetchone():
        raise RuntimeError("guest audio migration broke foreign keys")
