#!/usr/bin/env bash
# Privacy check: scans the working tree (tracked + untracked, minus ignored files, node_modules, dist and
# docs/design) and the full git history for
#   - every line of the private denylist ($HUEY_DENYLIST, default ~/.config/huey-privacy/denylist.txt),
#     case-insensitive (package-lock.json excepted); matches are reported as "denylist match" and the word itself is never printed;
#   - generic patterns: private IPv4, email addresses, access_token/password with a literal value, JWTs.
# Exits 1 and lists location + category on any finding. Without a denylist file the denylist part is skipped
# (CI); with HUEY_REQUIRE_DENYLIST=1 a missing file is an error.
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"

DENYLIST="${HUEY_DENYLIST:-$HOME/.config/huey-privacy/denylist.txt}"
if [[ ! -f "$DENYLIST" ]]; then
  if [[ "${HUEY_REQUIRE_DENYLIST:-0}" == 1 ]]; then
    echo "privacy-check: denylist not found (set HUEY_DENYLIST)" >&2
    exit 2
  fi
  echo "privacy-check: no denylist file; checking generic patterns only"
  DENYLIST=""
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# Working-tree files (NUL separated).
git ls-files -z --cached --others --exclude-standard \
  | perl -0ne 'print unless m{(^|/)(node_modules|dist)/|^docs/design/}' >"$TMP/files"

# One scanner for both inputs. Input lines are "<location>\t<text>"; output "<location>: <category>".
cat >"$TMP/scan.pl" <<'PERL'
use strict;
use warnings;
my ($denyfile) = @ARGV;
my @deny;
if ($denyfile) {
  open(my $fh, '<', $denyfile) or die "cannot read denylist\n";
  while (my $w = <$fh>) {
    $w =~ s/\r?\n$//; $w =~ s/^\s+|\s+$//g;
    next if $w eq '' || $w =~ /^#/;
    push @deny, lc $w;
  }
  close $fh;
}
my %allowed_email = map { lc($_) => 1 } (
  '171887056+Starkkaman@users.noreply.github.com',
  'noreply@anthropic.com',
);
my $found = 0;
my %seen;
sub report { my ($loc, $cat) = @_; return if $seen{"$loc\0$cat"}++; print "$loc: $cat\n"; $found = 1; }
while (my $line = <STDIN>) {
  chomp $line;
  my ($loc, $text) = split /\t/, $line, 2;
  next unless defined $text;
  my $lc = lc $text;
  # package-lock.json only holds public npm metadata (third-party maintainer names can collide with the denylist);
  # it still gets the generic checks.
  my $skip_deny = $loc =~ /(^|\s)package-lock\.json:|history \S+ package-lock\.json$/;
  for my $w ($skip_deny ? () : @deny) { if (index($lc, $w) >= 0) { report($loc, 'denylist match'); last; } }
  report($loc, 'private IPv4')
    if $text =~ /(?<![\d.])(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}(?![\d.]*\d)/;
  while ($text =~ /([A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g) {
    report($loc, 'email address') unless $allowed_email{lc $1};
  }
  report($loc, 'credential literal')
    if $text =~ /\b(?:access_token|password)\b["']?\s*[:=]\s*["'][^"'\s]{3,}["']/i;
  report($loc, 'JWT-like token') if $text =~ /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\./;
}
exit $found;
PERL

status=0

# 1. Working tree (text files only).
xargs -0 -r perl -ne 'next if -B $ARGV; chomp; print "$ARGV:$.\t$_\n"; close ARGV if eof' <"$TMP/files" \
  | perl "$TMP/scan.pl" "$DENYLIST" || status=1

# 2. Full git history: every added/removed line, plus commit messages and author/committer identities.
if git rev-parse --verify -q HEAD >/dev/null; then
  git log --all -p --no-color --no-ext-diff --format='commit %H%nauthor %an <%ae>%ncommitter %cn <%ce>%n%B' \
    | perl -ne '
        chomp;
        if (/^commit ([0-9a-f]{40})$/) { $c = substr($1, 0, 10); $f = "(message)"; next; }
        if (/^\+\+\+ b\/(.*)$/) { $f = $1; next; }
        next if /^(diff --git|index |--- |\+\+\+ |@@ )/;
        print "history $c $f\t$_\n";' \
    | perl "$TMP/scan.pl" "$DENYLIST" || status=1
fi

if [[ $status -ne 0 ]]; then
  echo "privacy-check: FAILED (fix the lines above; history findings need a rewrite before any push)" >&2
  exit 1
fi
echo "privacy-check: OK"
