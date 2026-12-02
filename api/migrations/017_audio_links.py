def upgrade(conn):
    conn.execute(
        """
        create table audio_link_limits (
            api_key_id integer primary key references api_keys(id) on delete cascade,
            signing_key blob not null,
            window_start integer not null,
            issued integer not null
        )
        """
    )
