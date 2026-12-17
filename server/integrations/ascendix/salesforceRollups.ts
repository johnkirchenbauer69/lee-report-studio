import type {
  AvailabilitySizeBucket,
  HistoricalMarketPeriod,
  MarketMetrics,
  SubmarketMetrics,
} from "../../../src/report-engine/schema/industrialMarketReport.ts";
import type { SalesforceRecord } from "../salesforce/SalesforceClient.ts";
import { salesforceFieldMap as mapping } from "./salesforceFieldMap.ts";
import { normalizeQuarterBounds } from "./salesforceNormalization.ts";

const numeric = (record: SalesforceRecord, field: { apiName: string }) => {
  const value = record[field.apiName];
  if (value === null || value === undefined || value === "") return 0;
  const parsed = Number(value);
  if (!Number.isFinite(parsed))
    throw new Error(`Salesforce returned an invalid ${field.apiName}.`);
  return parsed;
};
const sum = (rows: SalesforceRecord[], field: { apiName: string }) =>
  rows.reduce((total, row) => total + numeric(row, field), 0);
const completeSum = (
  rows: SalesforceRecord[],
  field: { apiName: string },
): number | undefined =>
  rows.every((row) => {
    const value = row[field.apiName];
    return value !== null && value !== undefined && value !== "";
  })
    ? sum(rows, field)
    : undefined;

export function hasBlankVolumeAndZeroSales(row: SalesforceRecord): boolean {
  const { salesVolume, salesTransactions } = mapping.marketData;
  const volume = row[salesVolume.apiName];
  const count = row[salesTransactions.apiName];
  return (volume == null || volume === "") && (count === 0 || count === "0");
}

export const AVAILABILITY_SIZE_BUCKETS = [
  { bucket: "20-75k SF", minimum: 20_000, maximum: 75_000 },
  { bucket: "75-150k SF", minimum: 75_000, maximum: 150_000 },
  { bucket: "150-250k SF", minimum: 150_000, maximum: 250_000 },
  { bucket: "250-500k SF", minimum: 250_000, maximum: 500_000 },
  { bucket: "500k SF+", minimum: 500_000, maximum: Number.POSITIVE_INFINITY },
] as const;

/**
 * Buckets the already-scoped eligible Property_Data rows without exposing
 * records client-side. `buildingCount` is the number of DISTINCT buildings
 * (Property__c, falling back to the Property_Data row Id when unlinked)
 * contributing Available SF to the bucket -- duplicate rows for the same
 * Property never count twice -- and is forced to 0 whenever the bucket's
 * Available SF is 0.
 */
export function aggregateAvailabilityBySize(
  rows: SalesforceRecord[],
): AvailabilitySizeBucket[] {
  const field = mapping.propertyData.availableSf;
  const propertyField = mapping.propertyData.propertyId.apiName;
  const buildingKey = (row: SalesforceRecord) =>
    String(row[propertyField] ?? "").trim() || `row:${String(row.Id ?? "")}`;
  return AVAILABILITY_SIZE_BUCKETS.map(({ bucket, minimum, maximum }) => {
    const members = rows.filter((row) => {
      const availableSf = numeric(row, field);
      return availableSf >= minimum && availableSf < maximum;
    });
    const availableSf = sum(members, field);
    const buildings = new Set(
      members.filter((row) => numeric(row, field) > 0).map(buildingKey),
    );
    return {
      bucket,
      availableSf,
      buildingCount: availableSf > 0 ? buildings.size : 0,
    };
  });
}

/**
 * A Market_Data median is authoritative only for its own single submarket row.
 * Multiple submarket medians cannot be combined into a transaction median.
 */
export const verifiedMedianSalesPricePsf = (rows: SalesforceRecord[]) => {
  if (rows.length !== 1) return null;
  const value = numeric(
    rows[0]!,
    mapping.marketData.medianSalesPricePerBuildingSf,
  );
  return value > 0 ? value : null;
};
export const verifiedSpeculativeShare = (
  underConstructionSf: number,
  underConstructionAvailableSf: number,
) =>
  underConstructionSf > 0
    ? Math.min(
        1,
        Math.max(0, underConstructionAvailableSf / underConstructionSf),
      )
    : 0;

export interface PropertyDataRollup {
  metrics: MarketMetrics;
  facts: {
    matchedProperties: number;
    inventorySf: number;
    vacantSf: number;
    availableSf: number;
    quarterlyNetAbsorptionSf: number;
    leasingActivitySf: number;
    deliveredSf: number;
    underConstructionSf: number;
    underConstructionAvailableSf: number;
    salesVolume: number;
    unlinkedMarketDataRows: number;
  };
}

export function rollupPropertyData(
  rows: SalesforceRecord[],
  marketDataSubmarkets: SubmarketMetrics[],
): PropertyDataRollup {
  const pd = mapping.propertyData;
  const inventorySf = sum(rows, pd.inventorySf);
  const vacantSf = sum(rows, pd.vacantSf);
  const availableSf = sum(rows, pd.availableSf);
  const underConstructionSf = sum(rows, pd.underConstructionSf);
  const underConstructionAvailableSf = sum(
    rows,
    pd.underConstructionAvailableSf,
  );
  const rentDenominator = marketDataSubmarkets.reduce(
    (total, row) => total + row.inventorySf,
    0,
  );
  const askingNetRentPsf =
    rentDenominator > 0
      ? marketDataSubmarkets.reduce(
          (total, row) => total + row.askingNetRentPsf * row.inventorySf,
          0,
        ) / rentDenominator
      : 0;
  const facts = {
    matchedProperties: rows.length,
    inventorySf,
    vacantSf,
    availableSf,
    quarterlyNetAbsorptionSf: sum(rows, pd.quarterlyNetAbsorptionSf),
    leasingActivitySf: sum(rows, pd.leasingActivitySf),
    deliveredSf: sum(rows, pd.deliveredSf),
    underConstructionSf,
    underConstructionAvailableSf,
    salesVolume: sum(rows, pd.salesVolume),
    unlinkedMarketDataRows: rows.filter((row) => !row[pd.marketDataId.apiName])
      .length,
  };
  return {
    facts,
    metrics: {
      inventorySf,
      deliveredSf: facts.deliveredSf,
      underConstructionSf,
      speculativeShare: verifiedSpeculativeShare(
        underConstructionSf,
        underConstructionAvailableSf,
      ),
      quarterlyNetAbsorptionSf: facts.quarterlyNetAbsorptionSf,
      vacancyRate: inventorySf > 0 ? vacantSf / inventorySf : 0,
      availabilityRate: inventorySf > 0 ? availableSf / inventorySf : 0,
      askingNetRentPsf,
      salesVolume: facts.salesVolume,
    },
  };
}

export type QuarterlyMarketPeriod = Omit<
  HistoricalMarketPeriod,
  "trailing12MonthNetAbsorptionSf" | "trailing12MonthNetAbsorptionStatus"
> & {
  sourceIds?: string[];
};

const optionalMetric = (
  record: SalesforceRecord,
  field: { apiName: string },
): number | null => {
  const raw = record[field.apiName];
  if (raw === null || raw === undefined || raw === "") return null;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed))
    throw new Error(`Salesforce returned an invalid ${field.apiName}.`);
  return parsed;
};

/** Metric keys a first-class Overall Market row maps one-to-one. */
export const OVERALL_MARKET_PERIOD_METRICS = [
  ["quarterlyNetAbsorptionSf", "quarterlyNetAbsorptionSf"],
  ["vacancyRate", "vacancyRate"],
  ["availabilityRate", "availabilityRate"],
  ["underConstructionSf", "underConstructionSf"],
  ["deliveredSf", "deliveredSf"],
  ["deliveredBuildings", "deliveredBuildings"],
  ["underConstructionBuildings", "underConstructionBuildings"],
  ["salesVolume", "salesVolume"],
  ["salesTransactions", "salesTransactions"],
  ["medianSalesPricePsf", "medianSalesPricePerBuildingSf"],
  ["leasingActivitySf", "leasingActivitySf"],
] as const satisfies ReadonlyArray<
  readonly [keyof QuarterlyMarketPeriod, keyof typeof mapping.marketData]
>;

/**
 * ONE first-class Overall Market Market_Data__c row IN = ONE report quarter
 * OUT. No summing, averaging, ratio recomputation or median suppression,
 * and every null on the row stays null (AUTHORITATIVE_NULL): an existing
 * Overall row is never field-level backfilled from submarkets, Property_Data
 * or anything else. Percent fields are expected to be pre-normalized by
 * normalizeSalesforceMarketDataRecord (fractions).
 */
export function mapOverallMarketPeriod(
  period: string,
  row: SalesforceRecord,
): QuarterlyMarketPeriod {
  const md = mapping.marketData;
  const values = Object.fromEntries(
    OVERALL_MARKET_PERIOD_METRICS.map(([key, field]) => [
      key,
      optionalMetric(row, md[field]),
    ]),
  ) as Record<(typeof OVERALL_MARKET_PERIOD_METRICS)[number][0], number | null>;
  const label = normalizeQuarterBounds(period).label;
  const externalId = String(row[md.externalId.apiName] ?? "").trim();
  return {
    period: label,
    ...values,
    source: {
      authority: "OVERALL_MARKET_RECORD",
      quarter: label,
      ...(externalId ? { externalIds: [externalId] } : {}),
      authoritativeNulls: OVERALL_MARKET_PERIOD_METRICS.filter(
        ([key]) => values[key] === null,
      ).map(([key]) => key),
    },
    sourceIds: [String(row.Id)].filter(Boolean),
  };
}

export function aggregateQuarterlyMarketPeriod(
  period: string,
  rows: SalesforceRecord[],
): QuarterlyMarketPeriod {
  const md = mapping.marketData;
  const inventory = sum(rows, md.inventorySf);
  return {
    period: normalizeQuarterBounds(period).label,
    quarterlyNetAbsorptionSf: sum(rows, md.quarterlyNetAbsorptionSf),
    vacancyRate: inventory > 0 ? sum(rows, md.totalVacantSf) / inventory : 0,
    availabilityRate:
      inventory > 0 ? sum(rows, md.totalAvailableSf) / inventory : 0,
    underConstructionSf: sum(rows, md.underConstructionSf),
    deliveredSf: completeSum(rows, md.deliveredSf),
    deliveredBuildings: completeSum(rows, md.deliveredBuildings),
    underConstructionBuildings: completeSum(rows, md.underConstructionBuildings),
    salesVolume: completeSum(
      rows.map((row) => hasBlankVolumeAndZeroSales(row)
        ? { ...row, [md.salesVolume.apiName]: 0 }
        : row),
      md.salesVolume,
    ),
    // Same rows as salesVolume, so the count describes exactly the Sale
    // population behind the bar. Undefined unless every row publishes it.
    salesTransactions: completeSum(rows, md.salesTransactions),
    medianSalesPricePsf: verifiedMedianSalesPricePsf(rows),
    leasingActivitySf: sum(rows, md.leasingActivitySf),
    sourceIds: rows.map((row) => String(row.Id)).filter(Boolean),
  };
}

export interface Trailing12MonthNetAbsorptionResult {
  value: number | null;
  status: "complete" | "insufficient_history" | "authoritative_null";
  inputPeriods: string[];
  missingPeriods: string[];
  /** Required quarters that exist but carry an authoritative null. */
  nullPeriods?: string[];
  sourceIds: string[];
}

const quarterOrdinal = (period: string) => {
  const { year, quarter } = normalizeQuarterBounds(period);
  return year * 4 + quarter - 1;
};

const periodFromOrdinal = (ordinal: number) => {
  const year = Math.floor(ordinal / 4);
  const quarter = (ordinal % 4) + 1;
  return `${year} Q${quarter}`;
};

/** Calculates a signed rolling four-quarter sum without zero-filling gaps. */
export function calculateTrailing12MonthNetAbsorption(
  periods: Array<{
    period: string;
    quarterlyNetAbsorptionSf: number | null;
    sourceIds?: string[];
  }>,
  targetPeriod: string,
): Trailing12MonthNetAbsorptionResult {
  const normalized = periods
    .map((period) => ({
      ...period,
      period: normalizeQuarterBounds(period.period).label,
      ordinal: quarterOrdinal(period.period),
    }))
    .sort((left, right) => right.ordinal - left.ordinal);
  const byOrdinal = new Map<number, (typeof normalized)[number]>();
  for (const period of normalized) {
    if (byOrdinal.has(period.ordinal))
      throw new Error(
        `Duplicate quarterly net absorption input for ${period.period}.`,
      );
    byOrdinal.set(period.ordinal, period);
  }
  const targetOrdinal = quarterOrdinal(targetPeriod);
  const inputPeriods = [0, 1, 2, 3].map((offset) =>
    periodFromOrdinal(targetOrdinal - offset),
  );
  const inputs = [0, 1, 2, 3].map((offset) =>
    byOrdinal.get(targetOrdinal - offset),
  );
  const missingPeriods = inputPeriods.filter((_, index) => !inputs[index]);
  const sourceIds = inputs.flatMap((input) => input?.sourceIds ?? []);
  if (missingPeriods.length)
    return {
      value: null,
      status: "insufficient_history",
      inputPeriods,
      missingPeriods,
      sourceIds,
    };
  // A required quarter that exists with an authoritative-null absorption
  // makes the trailing value unavailable; it is never zero-filled or
  // replaced from another source.
  const nullPeriods = inputPeriods.filter(
    (_, index) => inputs[index]!.quarterlyNetAbsorptionSf === null,
  );
  if (nullPeriods.length)
    return {
      value: null,
      status: "authoritative_null",
      inputPeriods,
      missingPeriods: [],
      nullPeriods,
      sourceIds,
    };
  return {
    value: inputs.reduce(
      (total, input) => total + input!.quarterlyNetAbsorptionSf!,
      0,
    ),
    status: "complete",
    inputPeriods,
    missingPeriods: [],
    sourceIds,
  };
}
