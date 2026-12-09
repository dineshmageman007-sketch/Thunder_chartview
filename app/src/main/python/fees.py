"""Platform fee calculator matching CoinDCX Futures + 18% GST rules."""

from __future__ import annotations

GST_MULTIPLIER = 1.18

FEE_PROFILES = {
    "crypto_futures": {
        "id": "crypto_futures",
        "name": "Crypto Futures (CoinDCX + 18% GST)",
        "market": "Coins",
        "entry_maker_pct": 0.02,
        "entry_taker_pct": 0.05,
        "exit_maker_pct": 0.02,
        "exit_taker_pct": 0.05,
        "gst_pct": 18.0,
    },
    "commodities_futures": {
        "id": "commodities_futures",
        "name": "Commodities Futures (CoinDCX + 18% GST)",
        "market": "Commodities",
        "entry_maker_pct": 0.01,
        "entry_taker_pct": 0.01,
        "exit_maker_pct": 0.01,
        "exit_taker_pct": 0.01,
        "gst_pct": 18.0,
    },
}


def get_fee_profiles() -> list[dict]:
    return list(FEE_PROFILES.values())


def calculate_trade_fees(
    profile_id: str,
    side: str,
    capital: float,
    leverage: float,
    entry_price: float,
    exit_price: float,
    exit_type: str = "Auto",
    funding: float = 0.0,
    entry_type: str = "Maker",
) -> dict:
    """
    Calculate gross P/L, entry/exit fees (with 18% GST), net P/L, and R/R stats.
    Matches JournalApp logic:
      - Crypto Futures: Entry Maker 0.02%, Exit Maker 0.02% (win) / Taker 0.05% (loss), + 18% GST
      - Commodities Futures: Entry 0.01%, Exit 0.01% (Maker & Taker same), + 18% GST
    """
    profile = FEE_PROFILES.get(profile_id, FEE_PROFILES["crypto_futures"])
    is_short = side.lower() == "short"
    direction = -1.0 if is_short else 1.0
    lev = max(float(leverage or 1.0), 0.01)
    cap = max(float(capital or 0.0), 0.0)
    margin = cap * lev

    if entry_price <= 0:
        raise ValueError("entry_price must be > 0")

    move_pct = direction * (exit_price - entry_price) / entry_price
    gross_pl = move_pct * margin

    is_commodities = profile["market"] == "Commodities"
    is_entry_taker = entry_type.lower() == "taker"
    entry_rate = (0.01 if is_commodities else (0.05 if is_entry_taker else 0.02)) / 100.0
    entry_fee = -(margin * entry_rate * GST_MULTIPLIER) + float(funding or 0.0)

    if exit_type == "Auto":
        resolved_exit = "Maker" if gross_pl >= 0 else "Taker"
    else:
        resolved_exit = "Maker" if exit_type.lower() == "maker" else "Taker"

    if is_commodities:
        exit_rate_pct = 0.01
    else:
        exit_rate_pct = 0.02 if resolved_exit == "Maker" else 0.05

    exit_notional = (margin - gross_pl) if is_short else (margin + gross_pl)
    exit_notional = max(exit_notional, 0.0)
    exit_fee = -(exit_notional * (exit_rate_pct / 100.0) * GST_MULTIPLIER)

    total_fees = entry_fee + exit_fee
    net_pl = gross_pl + total_fees
    net_pct = (net_pl / cap * 100.0) if cap > 0 else 0.0

    # Approximate round-trip fee % on notional for breakeven display
    round_trip_rate = (entry_rate + (exit_rate_pct / 100.0)) * GST_MULTIPLIER
    breakeven_price = entry_price * (1.0 + direction * round_trip_rate)

    return {
        "profile_id": profile["id"],
        "market": profile["market"],
        "side": "Short" if is_short else "Long",
        "capital": round(cap, 4),
        "leverage": lev,
        "margin": round(margin, 4),
        "gross_pl": round(gross_pl, 4),
        "entry_fee": round(entry_fee, 4),
        "exit_fee": round(exit_fee, 4),
        "total_fees": round(total_fees, 4),
        "net_pl": round(net_pl, 4),
        "net_pct": round(net_pct, 4),
        "move_pct": round(move_pct * 100.0, 4),
        "exit_type": resolved_exit,
        "exit_fee_pct": exit_rate_pct,
        "breakeven_price": round(breakeven_price, 6),
    }
