---
"@lushly-dev/violet-elements": patch
---

`violet-data-grid`'s local sort orders a column by value when every cell in it is a number or blank, so decimals (`3.18` before `3.2`) and negatives (`-2` before `-1`) sort correctly; `±Infinity` sorts by value, blanks and `NaN` keep the blanks' place, and integers past 2^53 (bigint cells, 64-bit ids) keep their exact order. A column with any other text keeps the natural text order. Text that reads as a decimal number sorts by value too, so a column holding only two-part versions such as `2.9` and `2.10` now orders them as decimals; codes with a capital `E` (`12E4`) stay text (#4072).
