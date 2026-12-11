#!/usr/bin/env python3
"""Apply all D1 migrations to an in-memory SQLite database and check invariants.

Uses only Python's standard library. Run with:
    python3 scripts/test-migrations.py
"""
from pathlib import Path
import sqlite3

ROOT = Path(__file__).resolve().parents[1]
MIGRATIONS = [
    ROOT / "migrations/0001_catalogue_and_community.sql",
    ROOT / "migrations/0002_identity_and_artist_ownership.sql",
    ROOT / "migrations/0003_artist_studio_and_releases.sql",
    ROOT / "migrations/0004_accounts_activation.sql",
    ROOT / "migrations/0005_monetisation.sql",
    ROOT / "migrations/0006_oauth_identities.sql",
    ROOT / "migrations/0007_distribution.sql",
    ROOT / "migrations/0008_artist_links.sql",
    ROOT / "migrations/0009_payout_methods.sql",
    ROOT / "migrations/0010_treasurer_and_payout_runs.sql",
    ROOT / "migrations/0011_content_categories.sql",
]


def require(condition, message):
    if not condition:
        raise AssertionError(message)


def expect_integrity_error(connection, sql, parameters=()):
    try:
        connection.execute(sql, parameters)
    except sqlite3.IntegrityError:
        return
    raise AssertionError(f"Expected an integrity constraint to reject: {sql}")


def main():
    db = sqlite3.connect(":memory:")
    db.execute("PRAGMA foreign_keys = ON")

    for migration in MIGRATIONS:
        require(migration.is_file(), f"Missing migration: {migration.name}")
        db.executescript(migration.read_text(encoding="utf-8"))
        print(f"PASS applied {migration.name}")

    tables = {
        row[0]
        for row in db.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table'"
        )
    }
    expected_tables = {
        "artists", "albums", "tracks", "playlists", "playlist_tracks",
        "user_favorites", "artist_follows", "users", "user_sessions",
        "email_verification_tokens", "password_reset_tokens",
        "artist_memberships", "artist_invites", "security_audit_log",
        "artist_verification_requests", "rate_limits",
        "monetisation_settings", "listen_tickets", "device_daily_counters",
        "track_listens_daily", "ad_campaigns", "ad_tickets",
        "ad_impressions_daily", "artist_payouts", "user_identities", "distribution_requests", "artist_payout_methods", "platform_roles", "payout_runs",
    }
    require(expected_tables <= tables, "One or more expected tables are missing")

    db.execute(
        "INSERT INTO artists (id, slug, display_name) VALUES (?, ?, ?)",
        ("artist-1", "artist-one", "Artist One"),
    )
    links = db.execute(
        "SELECT tiktok_url, facebook_url, spotify_url, apple_music_url, audiomack_url, boomplay_url "
        "FROM artists WHERE id = 'artist-1'"
    ).fetchone()
    require(links == ("",) * 6, "New artist link columns must default to an empty string")
    db.execute(
        "INSERT INTO users (id, email, password_hash, display_name, status) "
        "VALUES (?, ?, ?, ?, ?)",
        ("user-1", "artist@example.test", "test-hash", "Artist User", "active"),
    )
    db.execute(
        "INSERT INTO artist_memberships (artist_id, user_id, role) "
        "VALUES (?, ?, ?)",
        ("artist-1", "user-1", "owner"),
    )
    db.execute(
        "INSERT INTO albums (id, artist_id, title, slug, release_type, status) "
        "VALUES (?, ?, ?, ?, ?, ?)",
        ("album-1", "artist-1", "First Single", "first-single", "single", "draft"),
    )
    db.execute(
        "INSERT INTO tracks (id, artist_id, album_id, r2_key, title, track_number) "
        "VALUES (?, ?, ?, ?, ?, ?)",
        ("track-1", "artist-1", "album-1", "tracks/test.mp3", "First Track", 1),
    )
    db.commit()
    db.execute(
        "INSERT INTO user_sessions (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)",
        ("session-1", "user-1", "hashed-session-token", "2099-01-01T00:00:00Z"),
    )
    db.execute(
        "INSERT INTO artist_invites (id, artist_id, invited_by_user_id, email, role, token_hash, expires_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?)",
        ("invite-1", "artist-1", "user-1", "editor@example.test", "editor",
         "hashed-invite-token", "2099-01-01T00:00:00Z"),
    )
    db.execute(
        "INSERT INTO playlists (id, owner_user_id, title) VALUES (?, ?, ?)",
        ("playlist-1", "user-1", "Mauritanian favorites"),
    )
    db.execute(
        "INSERT INTO playlist_tracks (playlist_id, track_id, position) VALUES (?, ?, ?)",
        ("playlist-1", "track-1", 1),
    )
    db.execute(
        "INSERT INTO user_favorites (user_id, track_id) VALUES (?, ?)",
        ("user-1", "track-1"),
    )
    db.execute(
        "INSERT INTO artist_follows (user_id, artist_id) VALUES (?, ?)",
        ("user-1", "artist-1"),
    )
    print("PASS valid artist, membership, release, track, session, invitation, playlist, favorite, and follow records")

    expect_integrity_error(
        db,
        "INSERT INTO artist_memberships (artist_id, user_id, role) VALUES (?, ?, ?)",
        ("artist-1", "user-1", "administrator"),
    )
    expect_integrity_error(
        db,
        "INSERT INTO albums (id, artist_id, title, slug, release_type, status) "
        "VALUES (?, ?, ?, ?, ?, ?)",
        ("album-bad", "artist-1", "Bad", "bad", "mixtape", "draft"),
    )
    expect_integrity_error(
        db,
        "INSERT INTO tracks (id, artist_id, album_id, r2_key, title, track_number) "
        "VALUES (?, ?, ?, ?, ?, ?)",
        ("track-bad", "artist-1", "album-1", "tracks/bad.mp3", "Bad", 0),
    )
    expect_integrity_error(
        db,
        "INSERT INTO tracks (id, artist_id, album_id, r2_key, title, explicit_content) "
        "VALUES (?, ?, ?, ?, ?, ?)",
        ("track-bad-2", "artist-1", "album-1", "tracks/bad2.mp3", "Bad", 2),
    )
    expect_integrity_error(
        db,
        "INSERT INTO users (id, email, password_hash, display_name, status) VALUES (?, ?, ?, ?, ?)",
        ("user-bad", "inactive@example.test", "hash", "Bad User", "deleted"),
    )
    expect_integrity_error(
        db,
        "INSERT INTO artist_invites (id, artist_id, invited_by_user_id, email, role, token_hash, expires_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?)",
        ("invite-bad", "artist-1", "user-1", "bad@example.test", "admin",
         "hashed-bad-invite", "2099-01-01T00:00:00Z"),
    )
    expect_integrity_error(
        db,
        "INSERT INTO users (id, email, password_hash, display_name) VALUES (?, ?, ?, ?)",
        ("user-duplicate", "ARTIST@example.test", "hash", "Duplicate Email"),
    )
    expect_integrity_error(
        db,
        "INSERT INTO albums (id, artist_id, title, slug, release_type, status) "
        "VALUES (?, ?, ?, ?, ?, ?)",
        ("album-bad-status", "artist-1", "Bad Status", "bad-status", "single", "queued"),
    )
    expect_integrity_error(
        db,
        "INSERT INTO artists (id, slug, display_name, verified) VALUES (?, ?, ?, ?)",
        ("artist-bad", "artist-bad", "Bad Artist", 2),
    )
    expect_integrity_error(
        db,
        "INSERT INTO artist_memberships (artist_id, user_id, role) VALUES (?, ?, ?)",
        ("missing-artist", "user-1", "editor"),
    )
    expect_integrity_error(
        db,
        "INSERT INTO artist_memberships (artist_id, user_id, role) VALUES (?, ?, ?)",
        ("artist-1", "user-1", "editor"),
    )
    expect_integrity_error(
        db,
        "INSERT INTO user_sessions (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)",
        ("session-duplicate", "user-1", "hashed-session-token", "2099-01-01T00:00:00Z"),
    )
    expect_integrity_error(
        db,
        "INSERT INTO artist_invites (id, artist_id, invited_by_user_id, email, role, token_hash, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        ("invite-duplicate-token", "artist-1", "user-1", "another@example.test", "editor",
         "hashed-invite-token", "2099-01-01T00:00:00Z"),
    )
    expect_integrity_error(
        db,
        "INSERT INTO playlists (id, owner_user_id, title, is_public) VALUES (?, ?, ?, ?)",
        ("playlist-bad", "user-1", "Bad visibility", 2),
    )
    expect_integrity_error(
        db,
        "INSERT INTO playlist_tracks (playlist_id, track_id, position) VALUES (?, ?, ?)",
        ("playlist-1", "track-1", 2),
    )
    expect_integrity_error(
        db,
        "INSERT INTO user_favorites (user_id, track_id) VALUES (?, ?)",
        ("user-1", "track-1"),
    )
    expect_integrity_error(
        db,
        "INSERT INTO artist_follows (user_id, artist_id) VALUES (?, ?)",
        ("user-1", "artist-1"),
    )
    print("PASS role, account-status, invite-role, email uniqueness, release-type/status, track-number, explicit-content, verification flag, foreign-key, token uniqueness, playlist visibility, and relation uniqueness constraints")

    db.execute(
        "INSERT INTO tracks (id, artist_id, album_id, r2_key, title, isrc) "
        "VALUES (?, ?, ?, ?, ?, ?)",
        ("track-2", "artist-1", "album-1", "tracks/second.mp3", "Second", "TEST12345678"),
    )
    expect_integrity_error(
        db,
        "INSERT INTO tracks (id, artist_id, album_id, r2_key, title, isrc) "
        "VALUES (?, ?, ?, ?, ?, ?)",
        ("track-3", "artist-1", "album-1", "tracks/third.mp3", "Third", "TEST12345678"),
    )
    expect_integrity_error(
        db,
        "INSERT INTO tracks (id, artist_id, album_id, r2_key, title) VALUES (?, ?, ?, ?, ?)",
        ("track-duplicate-key", "artist-1", "album-1", "tracks/test.mp3", "Duplicate object"),
    )
    print("PASS non-empty ISRC and R2 object-key uniqueness")

    db.execute(
        "INSERT INTO artist_verification_requests "
        "(id, artist_id, submitted_by_user_id, status) VALUES (?, ?, ?, ?)",
        ("verification-1", "artist-1", "user-1", "pending"),
    )
    expect_integrity_error(
        db,
        "INSERT INTO artist_verification_requests "
        "(id, artist_id, submitted_by_user_id, status) VALUES (?, ?, ?, ?)",
        ("verification-bad", "artist-1", "user-1", "verified"),
    )
    print("PASS verification request state constraints")

    admin_default = db.execute("SELECT is_platform_admin FROM users WHERE id = ?", ("user-1",)).fetchone()[0]
    require(admin_default == 0, "New users must not be platform administrators by default")
    expect_integrity_error(db, "UPDATE users SET is_platform_admin = 2 WHERE id = ?", ("user-1",))
    db.execute("INSERT INTO rate_limits (bucket, window_start, count) VALUES ('login:ip:x', 100, 1)")
    expect_integrity_error(db, "INSERT INTO rate_limits (bucket, window_start, count) VALUES ('login:ip:x', 100, 1)")
    print("PASS account activation columns and rate limit constraints")

    db.execute("DELETE FROM artists WHERE id = ?", ("artist-1",))
    remaining = db.execute(
        "SELECT COUNT(*) FROM albums WHERE artist_id = ?", ("artist-1",)
    ).fetchone()[0]
    require(remaining == 0, "Artist deletion did not cascade to albums")
    track_after_artist_delete = db.execute(
        "SELECT artist_id, album_id, r2_key FROM tracks WHERE id = ?", ("track-1",)
    ).fetchone()
    require(track_after_artist_delete == (None, None, "tracks/test.mp3"),
            "Deleting an artist should detach catalogue metadata but preserve the R2 object key")
    require(
        db.execute("SELECT COUNT(*) FROM user_sessions WHERE user_id = ?", ("user-1",)).fetchone()[0] == 1,
        "Artist deletion unexpectedly removed the user's session",
    )
    db.execute("DELETE FROM users WHERE id = ?", ("user-1",))
    require(
        db.execute("SELECT COUNT(*) FROM user_sessions WHERE user_id = ?", ("user-1",)).fetchone()[0] == 0,
        "User deletion did not cascade to sessions",
    )
    print("PASS artist deletion preserves audio references and detaches track metadata")
    print("PASS user deletion cascades to sessions")

    # Monetisation constraints.
    db.execute(
        "INSERT INTO ad_campaigns (id, advertiser, title, kind, media_key, media_type, price_mru, target_impressions)"
        " VALUES ('c1', 'A', 'T', 'audio', 'ads/c1.mp3', 'audio/mpeg', 1000, 10)"
    )
    expect_integrity_error(db, "UPDATE ad_campaigns SET impressions = 11 WHERE id = 'c1'")
    expect_integrity_error(db, "UPDATE ad_campaigns SET kind = 'video' WHERE id = 'c1'")
    expect_integrity_error(
        db,
        "INSERT INTO ad_campaigns (id, advertiser, title, kind, media_key, media_type, price_mru, target_impressions)"
        " VALUES ('c2', 'A', 'T', 'audio', 'ads/c2.mp3', 'audio/mpeg', 10, 0)",
    )
    expect_integrity_error(
        db,
        "INSERT INTO artist_payouts (id, artist_key, artist_name, month, amount_mru, method)"
        " VALUES ('p1', 'name:a', 'A', '2026-1', 10, 'Bankily')",
    )
    expect_integrity_error(
        db,
        "INSERT INTO artist_payouts (id, artist_key, artist_name, month, amount_mru, method)"
        " VALUES ('p2', 'name:a', 'A', '2026-12', 0, 'Bankily')",
    )
    db.execute(
        "INSERT INTO ad_impressions_daily (day, campaign_id, r2_key, impressions) VALUES ('2026-12-11', 'c1', 'tracks/a.mp3', 1)"
    )
    db.execute("DELETE FROM ad_campaigns WHERE id = 'c1'")
    require(
        db.execute("SELECT COUNT(*) FROM ad_impressions_daily").fetchone()[0] == 0,
        "Campaign deletion did not cascade to its impressions",
    )
    print("PASS monetisation constraints (impression cap, kinds, payouts, cascades)")

    db.execute(
        "INSERT INTO artists (id, slug, display_name) VALUES (?, ?, ?)",
        ("artist-pay", "artist-pay", "Artist Pay"),
    )
    db.execute(
        "INSERT INTO artist_payout_methods (artist_id, provider, phone, holder_name) VALUES (?, ?, ?, ?)",
        ("artist-pay", "bankily", "22123456", "Artist Pay"),
    )
    expect_integrity_error(
        db,
        "UPDATE artist_payout_methods SET provider = 'paypal' WHERE artist_id = 'artist-pay'",
    )
    expect_integrity_error(
        db,
        "UPDATE artist_payout_methods SET phone = '1234567' WHERE artist_id = 'artist-pay'",
    )
    expect_integrity_error(
        db,
        "UPDATE artist_payout_methods SET phone = '52123456' WHERE artist_id = 'artist-pay'",
    )
    db.execute("DELETE FROM artists WHERE id = 'artist-pay'")
    require(
        db.execute("SELECT COUNT(*) FROM artist_payout_methods").fetchone()[0] == 0,
        "Artist deletion did not cascade to its payout method",
    )
    print("PASS payout method constraints (provider, Mauritanian phone number, cascade)")

    db.execute(
        "INSERT INTO users (id, email, password_hash, display_name, status) VALUES (?, ?, ?, ?, ?)",
        ("user-treasurer", "tresor@example.test", "test-hash", "Treasurer", "active"),
    )
    db.execute("INSERT INTO platform_roles (user_id, role) VALUES ('user-treasurer', 'treasurer')")
    expect_integrity_error(db, "INSERT INTO platform_roles (user_id, role) VALUES ('user-treasurer', 'owner')")
    expect_integrity_error(db, "INSERT INTO payout_runs (month) VALUES ('2026-1')")
    db.execute("INSERT INTO payout_runs (month) VALUES ('2026-11')")
    db.execute("DELETE FROM users WHERE id = 'user-treasurer'")
    require(
        db.execute("SELECT COUNT(*) FROM platform_roles").fetchone()[0] == 0,
        "User deletion did not cascade to platform roles",
    )
    print("PASS treasurer roles and payout runs")

    db.execute(
        "INSERT INTO users (id, email, password_hash, display_name, status) VALUES (?, ?, ?, ?, ?)",
        ("user-prefs", "prefs@example.test", "test-hash", "Prefs", "active"),
    )
    require(
        db.execute("SELECT hidden_categories, content_preferences_set FROM users WHERE id = 'user-prefs'").fetchone() == ("", 0),
        "New members must see everything until they choose",
    )
    expect_integrity_error(db, "UPDATE users SET content_preferences_set = 2 WHERE id = 'user-prefs'")
    db.execute("INSERT INTO artists (id, slug, display_name) VALUES ('artist-cat', 'artist-cat', 'Cat')")
    db.execute("INSERT INTO albums (id, artist_id, title, slug) VALUES ('album-cat', 'artist-cat', 'Cat', 'cat')")
    require(
        db.execute("SELECT category FROM albums WHERE id = 'album-cat'").fetchone()[0] == "music",
        "Existing and new releases default to music",
    )
    db.execute("UPDATE albums SET category = 'religious' WHERE id = 'album-cat'")
    expect_integrity_error(db, "UPDATE albums SET category = 'sport' WHERE id = 'album-cat'")
    print("PASS content categories and member preferences")

    db.close()
    print("All migration checks passed.")


if __name__ == "__main__":
    main()
