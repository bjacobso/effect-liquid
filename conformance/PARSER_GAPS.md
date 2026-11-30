# Parser compatibility gaps

The pinned LiquidJS parser and the Ruby expectations in `liquid-spec` disagree on many malformed templates. The harness keeps both outcomes visible. A parse-only fixture can match LiquidJS and still remain a known gap against its Ruby expectation.

The current report has 918 mismatches from `specs/parser_errors`: in all 918, LiquidJS parses and effect-liquid rejects with a syntax error; 0 cases have LiquidJS rejecting while effect-liquid parses. The largest parse-versus-error groups are include (120), render (109), cycle (92), unless (81), if (80), assign (66), echo (63), for (62), table row (61), and output variables (55). These counts describe parser permissiveness, not necessarily valid render behavior.

The parser accepts bare bracket context lookups such as `{{ ["name"] }}` and loop control inside a `for` `else` branch, classifies malformed raw/comment tag arguments as syntax errors, and performs bounded comment-body scanning to reject unclosed raw blocks or output delimiters inside comments. These changes match pinned LiquidJS cases without broadly accepting malformed expressions. Bare bracket cases where Ruby expects an error remain explicit dialect gaps.

Other parse-versus-error groups should be sampled and grouped by grammar rule before changing parser recovery, then tested against both parse and render behavior.
