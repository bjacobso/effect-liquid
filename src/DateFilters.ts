import { Clock, Effect, FiberRef } from "effect";
import { BuiltinFilterError } from "./Diagnostic.js";
import type { Filter, Signature } from "./Filter.js";
import { isDate, stringify, type Value } from "./Value.js";

export interface DateOptions {
  readonly dateFormat?: string;
  readonly locale?: string | undefined;
  readonly preserveTimezones?: boolean;
  readonly timezoneOffset?: number | string | undefined;
}

export const DEFAULT_DATE_FORMAT = "%A, %B %-e, %Y at %-l:%M %P %z";

export const dateOptionsRef = FiberRef.unsafeMake<DateOptions>({});

const TIMEZONE_PATTERN = /([zZ]|([+-])(\d{2}):?(\d{2}))$/;

const months = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
const weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const pad = (value: number | string, width = 2, fill = "0") => String(value).padStart(width, fill);

interface ResolvedDate {
  readonly instant: Date;
  readonly display: Date;
  readonly offset: number;
  readonly timezoneName: string;
  readonly locale: string | undefined;
}

function ianaTimezoneOffset(date: Date, timezone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  const local = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour"),
    get("minute"),
    get("second"),
    date.getUTCMilliseconds(),
  );
  return Math.round((date.getTime() - local) / 60_000);
}

function resolveTimezone(
  instant: Date,
  timezone: Value | undefined,
): { readonly offset: number; readonly timezoneName: string } {
  if (typeof timezone === "number") return { offset: timezone, timezoneName: "" };
  if (typeof timezone === "string")
    return { offset: ianaTimezoneOffset(instant, timezone), timezoneName: timezone };
  return { offset: 0, timezoneName: "UTC" };
}

function resolveDate(
  value: Value,
  options: DateOptions,
  nowMillis: number,
  timezoneArg?: Value,
): ResolvedDate | undefined {
  if (value === null) return undefined;
  const locale = options.locale || undefined;
  const effectiveTimezone = timezoneArg != null ? timezoneArg : options.timezoneOffset;

  let instant: Date;
  let offset: number;
  let timezoneName: string;

  if (isDate(value)) {
    if (Number.isNaN(value.getTime())) return undefined;
    instant = value;
    ({ offset, timezoneName } = resolveTimezone(instant, effectiveTimezone));
  } else if (typeof value === "number") {
    instant = new Date(value * 1000);
    if (Number.isNaN(instant.getTime())) return undefined;
    ({ offset, timezoneName } = resolveTimezone(instant, effectiveTimezone));
  } else if (typeof value === "string") {
    if (value === "now" || value === "today") {
      instant = new Date(nowMillis);
      ({ offset, timezoneName } = resolveTimezone(instant, effectiveTimezone));
    } else if (/^\d+$/.test(value)) {
      instant = new Date(Number(value) * 1000);
      if (Number.isNaN(instant.getTime())) return undefined;
      ({ offset, timezoneName } = resolveTimezone(instant, effectiveTimezone));
    } else if (options.preserveTimezones && timezoneArg === undefined) {
      instant = new Date(Date.parse(value));
      if (Number.isNaN(instant.getTime())) return undefined;
      const match = value.match(TIMEZONE_PATTERN);
      if (match && (match[1] === "Z" || match[1] === "z")) {
        offset = 0;
        timezoneName = "";
      } else if (match?.[2] && match[3] && match[4]) {
        const sign = match[2];
        offset =
          (sign === "+" ? -1 : 1) *
          (Number.parseInt(match[3], 10) * 60 + Number.parseInt(match[4], 10));
        timezoneName = "";
      } else {
        offset = instant.getTimezoneOffset();
        timezoneName = offset === 0 ? "UTC" : "";
      }
    } else {
      instant = new Date(Date.parse(value));
      if (Number.isNaN(instant.getTime())) return undefined;
      ({ offset, timezoneName } = resolveTimezone(instant, effectiveTimezone));
    }
  } else {
    return undefined;
  }

  const display = new Date(instant.getTime() - offset * 60_000);
  return { instant, display, offset, timezoneName, locale };
}

function formatOffset(offset: number, colon: boolean): string {
  const abs = Math.abs(offset);
  return `${offset > 0 ? "-" : "+"}${pad(Math.floor(abs / 60))}${colon ? ":" : ""}${pad(abs % 60)}`;
}

function format(resolved: ResolvedDate, pattern: string): string {
  const { display: date, offset, timezoneName, instant, locale } = resolved;
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const day = date.getUTCDate();
  const hour = date.getUTCHours();
  const weekday = date.getUTCDay();
  const dayOfYear =
    Math.floor((Date.UTC(year, month, day) - Date.UTC(year, 0, 1)) / 86_400_000) + 1;
  const week = (start: number) =>
    Math.floor(
      (dayOfYear + start - weekday - (7 - new Date(Date.UTC(year, 0, 1)).getUTCDay() + start)) / 7,
    ) + 1;
  const suffix =
    day >= 11 && day <= 13
      ? "th"
      : day % 10 === 1
        ? "st"
        : day % 10 === 2
          ? "nd"
          : day % 10 === 3
            ? "rd"
            : "th";
  const localeName = (options: Intl.DateTimeFormatOptions, fallback: string) =>
    locale
      ? new Intl.DateTimeFormat(locale, { ...options, timeZone: "UTC" }).format(date)
      : fallback;
  const shortWeekday = localeName({ weekday: "short" }, weekdays[weekday]!.slice(0, 3));
  const longWeekday = localeName({ weekday: "long" }, weekdays[weekday]!);
  const shortMonth = localeName({ month: "short" }, months[month]!.slice(0, 3));
  const longMonth = localeName({ month: "long" }, months[month]!);
  const codes: Record<string, string> = {
    a: shortWeekday,
    A: longWeekday,
    b: shortMonth,
    B: longMonth,
    h: shortMonth,
    C: String(Math.floor(year / 100)),
    d: String(day),
    e: String(day),
    H: String(hour),
    I: String(hour % 12 || 12),
    j: String(dayOfYear),
    k: String(hour),
    l: String(hour % 12 || 12),
    L: String(date.getUTCMilliseconds()),
    m: String(month + 1),
    M: String(date.getUTCMinutes()),
    N: pad(date.getUTCMilliseconds(), 3).padEnd(9, "0"),
    p: hour < 12 ? "AM" : "PM",
    P: hour < 12 ? "am" : "pm",
    q: suffix,
    s: String(Math.floor(instant.getTime() / 1000)),
    S: String(date.getUTCSeconds()),
    u: String(weekday || 7),
    U: String(week(0)),
    w: String(weekday),
    W: String(week(1)),
    y: String(year).slice(-2),
    Y: String(year),
    z: formatOffset(offset, false),
    Z: timezoneName,
    t: "\t",
    n: "\n",
    "%": "%",
    c: date.toLocaleString(locale ?? "en-US", { timeZone: "UTC" }),
    x: date.toLocaleDateString(locale ?? "en-US", { timeZone: "UTC" }),
    X: date.toLocaleTimeString(locale ?? "en-US", { timeZone: "UTC" }),
  };
  return pattern.replace(
    /%([-_0^#:]+)?(\d+)?([EO])?(.)/g,
    (
      matched,
      flags: string = "",
      width: string | undefined,
      _modifier: string | undefined,
      code: string,
    ) => {
      let value = codes[code];
      if (value === undefined) return matched;
      if (code === "z") value = formatOffset(offset, flags.includes(":"));
      else if (code === "Z") value = timezoneName || formatOffset(offset, flags.includes(":"));
      if (code === "N" && width) value = value.slice(0, Number(width)).padEnd(Number(width), "0");
      if (flags.includes("^")) value = value.toUpperCase();
      else if (flags.includes("#"))
        value = /[a-z]/.test(value) ? value.toUpperCase() : value.toLowerCase();
      const defaultWidth: Record<string, number> = {
        d: 2,
        e: 2,
        H: 2,
        I: 2,
        j: 3,
        k: 2,
        l: 2,
        L: 3,
        m: 2,
        M: 2,
        S: 2,
        U: 2,
        W: 2,
      };
      const size = flags.includes("-") ? 0 : Number(width) || defaultWidth[code] || 0;
      const fill =
        flags.includes("_") || ("e k l".split(" ").includes(code) && !flags.includes("0"))
          ? " "
          : "0";
      return value.padStart(Math.min(size, 1000), fill);
    },
  );
}

function run(
  name: string,
  value: Value,
  args: readonly Value[],
  options: DateOptions,
  nowMillis: number,
): Value {
  const resolved = resolveDate(value, options, nowMillis, name === "date" ? args[1] : undefined);
  if (!resolved) return value;
  if (name === "date") {
    return format(
      resolved,
      args[0] == null ? (options.dateFormat ?? DEFAULT_DATE_FORMAT) : stringify(args[0]),
    );
  }
  if (name === "date_to_xmlschema") return format(resolved, "%Y-%m-%dT%H:%M:%S%:z");
  if (name === "date_to_rfc822") return format(resolved, "%a, %d %b %Y %H:%M:%S %z");
  const monthCode = name === "date_to_string" ? "%b" : "%B";
  const day = resolved.display.getUTCDate();
  if (args[0] === "ordinal")
    return args[1] === "US"
      ? format(resolved, `${monthCode} ${day}%q, %Y`)
      : format(resolved, `${day}%q ${monthCode} %Y`);
  return format(resolved, `%d ${monthCode} %Y`);
}

const signatures: Record<string, Signature> = {
  date: {
    input: "any",
    output: "unknown",
    minArgs: 0,
    maxArgs: 2,
    positionalArguments: ["any", "any"],
  },
  date_to_xmlschema: {
    input: "any",
    output: "unknown",
    minArgs: 0,
    maxArgs: 0,
  },
  date_to_rfc822: {
    input: "any",
    output: "unknown",
    minArgs: 0,
    maxArgs: 0,
  },
  date_to_string: {
    input: "any",
    output: "unknown",
    minArgs: 0,
    maxArgs: 2,
    positionalArguments: ["string", "string"],
  },
  date_to_long_string: {
    input: "any",
    output: "unknown",
    minArgs: 0,
    maxArgs: 2,
    positionalArguments: ["string", "string"],
  },
};

export const filters: readonly [string, Filter<BuiltinFilterError>][] = [
  "date",
  "date_to_xmlschema",
  "date_to_rfc822",
  "date_to_string",
  "date_to_long_string",
].map((name) => [
  name,
  {
    signature: signatures[name]!,
    run: (value, args) =>
      Effect.flatMap(FiberRef.get(dateOptionsRef), (options) =>
        Effect.flatMap(
          value === "now" || value === "today" ? Clock.currentTimeMillis : Effect.succeed(0),
          (nowMillis) =>
            Effect.try({
              try: () => run(name, value, args, options, nowMillis),
              catch: (cause) => new BuiltinFilterError({ message: String(cause) }),
            }),
        ),
      ),
  },
]);
