#![forbid(unsafe_code)]

use clap::ValueEnum;
use serde::{Deserialize, Serialize};

pub const ZWNJ: char = '\u{200C}';

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DigitMode {
    Ascii,
    Persian,
    Keep,
}

fn map_digit(ch: char, mode: DigitMode) -> char {
    let val = match ch {
        '0'..='9' => Some((ch as u32) - ('0' as u32)),
        '\u{06F0}'..='\u{06F9}' => Some((ch as u32) - 0x06F0),
        '\u{0660}'..='\u{0669}' => Some((ch as u32) - 0x0660),
        _ => None,
    };
    match (val, mode) {
        (Some(d), DigitMode::Ascii) => char::from_u32(('0' as u32) + d).unwrap_or(ch),
        (Some(d), DigitMode::Persian) => char::from_u32(0x06F0 + d).unwrap_or(ch),
        _ => ch,
    }
}

fn is_ignorable_control(ch: char) -> bool {
    matches!(
        ch,
        '\u{FEFF}' | '\u{00AD}' | '\u{200B}' | '\u{200D}' | '\u{200E}' | '\u{200F}'
            | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}'
    ) || (ch.is_control() && ch != '\n' && ch != '\t')
}

/// Deterministic Persian/English Unicode normalizer preserving ZWNJ (\u{200C}) and line hierarchy.
pub fn normalize_persian(input: &str, digit_mode: DigitMode) -> String {
    let mut lines_out: Vec<String> = Vec::new();
    let unified = input.replace("\r\n", "\n").replace('\r', "\n");

    for raw_line in unified.split('\n') {
        let mut buf = String::with_capacity(raw_line.len());
        let mut prev_space = true;
        let mut prev_zwnj = false;

        for ch in raw_line.chars() {
            if is_ignorable_control(ch) {
                continue;
            }
            if ch == ZWNJ {
                if !prev_space && !prev_zwnj {
                    buf.push(ZWNJ);
                    prev_zwnj = true;
                }
                continue;
            }
            if ch == '\u{00A0}' || ch == '\t' || ch.is_whitespace() {
                if prev_zwnj {
                    buf.pop();
                    prev_zwnj = false;
                }
                if !prev_space {
                    buf.push(' ');
                    prev_space = true;
                }
                continue;
            }

            let mapped = match ch {
                '\u{064A}' | '\u{0649}' | '\u{06CD}' => '\u{06CC}',
                '\u{0643}' | '\u{06AA}' => '\u{06A9}',
                '\u{06C0}' => '\u{0647}',
                _ => map_digit(ch, digit_mode),
            };
            buf.push(mapped);
            prev_space = false;
            prev_zwnj = false;
        }

        while buf.ends_with(' ') || buf.ends_with(ZWNJ) {
            buf.pop();
        }
        lines_out.push(buf);
    }

    let mut final_lines: Vec<String> = Vec::with_capacity(lines_out.len());
    let mut empty_run = 0usize;
    for line in lines_out {
        if line.is_empty() {
            empty_run += 1;
            if empty_run <= 1 && !final_lines.is_empty() {
                final_lines.push(line);
            }
        } else {
            empty_run = 0;
            final_lines.push(line);
        }
    }
    while final_lines.last().is_some_and(String::is_empty) {
        final_lines.pop();
    }
    final_lines.join("\n")
}
