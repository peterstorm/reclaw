# Nasdaq Copenhagen weekday closing days. Pure: ISO date strings in, ISO date strings out.
# Used by fetch.sh (`include "exchange-calendar"`) and tested by exchange-calendar.test.ts.
#
# Closures confirmed against Cboe's European holiday schedule for 2026-27 (Christmas Eve,
# Christmas, New Year's Eve, New Year's Day, Maundy Thursday, Good Friday, Easter Monday,
# Ascension Day and the day after, Whit Monday). Boxing Day and Constitution Day (5 June)
# are Danish bank holidays that fell on weekends in that window, so they are unconfirmed.
# Listing a day here is harmless when the exchange is in fact open: the skill reads this
# only when no close for today exists.

def _idiv($a; $b): $a / $b | floor;
def _pad2: tostring | if length < 2 then "0" + . else . end;
def _shift($iso; $days): ($iso + "T00:00:00Z" | fromdateiso8601) + $days * 86400 | strftime("%Y-%m-%d");

# Gregorian Easter Sunday (anonymous / Meeus-Jones-Butcher algorithm).
def easter_sunday($y):
  ($y % 19) as $a | _idiv($y; 100) as $b | ($y % 100) as $c
  | _idiv($b; 4) as $d | ($b % 4) as $e | _idiv($b + 8; 25) as $f
  | _idiv($b - $f + 1; 3) as $g
  | ((19 * $a + $b - $d - $g + 15) % 30) as $h
  | _idiv($c; 4) as $i | ($c % 4) as $k
  | ((32 + 2 * $e + 2 * $i - $h - $k) % 7) as $l
  | _idiv($a + 11 * $h + 22 * $l; 451) as $m
  | ($h + $l - 7 * $m + 114) as $n
  | "\($y)-\(_idiv($n; 31) | _pad2)-\(($n % 31) + 1 | _pad2)";

def cph_closed_days($y):
  easter_sunday($y) as $easter
  | [
      {date: "\($y)-01-01", name: "New Year's Day"},
      {date: _shift($easter; -3), name: "Maundy Thursday"},
      {date: _shift($easter; -2), name: "Good Friday"},
      {date: _shift($easter; 1), name: "Easter Monday"},
      {date: _shift($easter; 39), name: "Ascension Day"},
      {date: _shift($easter; 40), name: "Day after Ascension"},
      {date: _shift($easter; 50), name: "Whit Monday"},
      {date: "\($y)-06-05", name: "Constitution Day"},
      {date: "\($y)-12-24", name: "Christmas Eve"},
      {date: "\($y)-12-25", name: "Christmas Day"},
      {date: "\($y)-12-26", name: "Boxing Day"},
      {date: "\($y)-12-31", name: "New Year's Eve"}
    ];

# The closure's name when Nasdaq Copenhagen is shut on $date (YYYY-MM-DD), else null.
def cph_holiday($date):
  [cph_closed_days($date[0:4] | tonumber)[] | select(.date == $date) | .name] | first;
