my $old = q{'"partial" = confirms the core but differs on details (numbers, scope, timing).',};
my $new = join("\n", map { "  $_" }
  q{'"supports" = the item reports the same facts as the claim. Different wording, rounding, a nearby place name, or extra details the claim does not mention still count as supports.',},
  q{'"partial" = the item confirms the main fact of the claim but gives a different value for a secondary detail that the claim states.',},
  q{'"contradicts" = the item reports a different value for the main fact of the claim, even if it never explicitly denies the claim (for example a different person, outcome, place or a clearly different key number).',},
  q{'"neutral" = the item is about the same topic but neither confirms nor conflicts with the specific facts of the claim.',});
local $/; my $s = <>; my $n = ($s =~ s/^\s*\Q$old\E/$new/m); die "line not found\n" unless $n; print $s;
