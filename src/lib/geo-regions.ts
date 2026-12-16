/**
 * Expansão offline por municípios e coordenadas de referência da base local.
 * Resolve somente nomes exatos (ou aliases explícitos), sem inferir capital por UF.
 * Distância em linha reta entre as referências municipais, não distância por estrada
 * nem prova de contiguidade. A origem solicitada permanece fixa entre os lotes.
 */
import municipalitiesData from "./data/brazil-municipalities.json";

export const BRAZIL_UFS = [
  "AC", "AL", "AP", "AM", "BA", "CE", "DF", "ES", "GO", "MA",
  "MT", "MS", "MG", "PA", "PB", "PR", "PE", "PI", "RJ", "RN",
  "RS", "RO", "RR", "SC", "SP", "SE", "TO"
] as const;

export const LOGRADOURO_PREFIX = /^(?:·\s*|[-–—]\s*)?(?:r\.|rua\b|av\.?\b|avenida\b|al\.|alameda\b|tr\.|travessa\b|pra[çc]a\b|pc\.|rod\.?\b|rodovia\b|estrada\b|est\.?\b|largo\b|quadra\b|qd\.|bloco\b|conjunto\b|lote\b|via\b|trav\.|beco\b|estradinha\b|passagem\b)/i;

function normalizeKey(str: string): string {
  return str
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[-–—/,\.]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Mesma normalização textual usada pelo engine; a identidade municipal inclui UF. */
export function normRegionName(str: string): string {
  return normalizeKey(str);
}

const STATE_NAMES: Record<string, string> = Object.assign(Object.create(null), {
  "acre": "AC", "alagoas": "AL", "amapa": "AP", "amazonas": "AM",
  "bahia": "BA", "ceara": "CE", "distrito federal": "DF", "espirito santo": "ES",
  "goias": "GO", "maranhao": "MA", "mato grosso": "MT", "mato grosso do sul": "MS",
  "minas gerais": "MG", "para": "PA", "paraiba": "PB", "parana": "PR",
  "pernambuco": "PE", "piaui": "PI", "rio de janeiro": "RJ", "rio grande do norte": "RN",
  "rio grande do sul": "RS", "rondonia": "RO", "roraima": "RR", "santa catarina": "SC",
  "sao paulo": "SP", "sergipe": "SE", "tocantins": "TO",
});
export const STATE_CAPITALS: Record<string, string> = Object.assign(Object.create(null), {
  AC: "Rio Branco", AL: "Maceió", AP: "Macapá", AM: "Manaus",
  BA: "Salvador", CE: "Fortaleza", DF: "Brasília", ES: "Vitória",
  GO: "Goiânia", MA: "São Luís", MT: "Cuiabá", MS: "Campo Grande",
  MG: "Belo Horizonte", PA: "Belém", PB: "João Pessoa", PR: "Curitiba",
  PE: "Recife", PI: "Teresina", RJ: "Rio de Janeiro", RN: "Natal",
  RS: "Porto Alegre", RO: "Porto Velho", RR: "Boa Vista", SC: "Florianópolis",
  SP: "São Paulo", SE: "Aracaju", TO: "Palmas",
});
const STATE_SUFFIX = new RegExp(`^(.+) (${[
  ...Object.keys(STATE_NAMES), ...BRAZIL_UFS.map(uf => uf.toLowerCase()),
].sort((a, b) => b.length - a.length).join("|")})$`);

const CITY_ALIASES: Record<string, string> = Object.assign(Object.create(null), {
  bh: "belo horizonte mg",
  sp: "sao paulo sp",
  rj: "rio de janeiro rj",
  df: "brasilia df",
});

type Municipality = readonly [name: string, uf: string, latitude: number, longitude: number];
const MUNICIPALITIES = municipalitiesData as unknown as readonly Municipality[];
const citiesByName = new Map<string, Municipality[]>();
const citiesByKey = new Map<string, Municipality>();
function cityKey(city: Municipality): string {
  return `${normalizeKey(city[0])} ${city[1].toLowerCase()}`;
}
for (const city of MUNICIPALITIES) {
  const name = normalizeKey(city[0]);
  citiesByName.set(name, [...(citiesByName.get(name) ?? []), city]);
  citiesByKey.set(cityKey(city), city);
}

/** Nome inteiro, opcionalmente seguido de UF/sua forma por extenso. Sem fuzzy match. */
function resolveMunicipality(region: string): Municipality | null {
  const clean = normalizeKey(region);
  if (CITY_ALIASES[clean]) return citiesByKey.get(CITY_ALIASES[clean]) ?? null;
  const exact = citiesByName.get(clean);
  if (exact) {
    // "Espírito Santo" pode ser estado, não uma autorização para ir ao município RN.
    return exact.length === 1 && (!STATE_NAMES[clean] || STATE_NAMES[clean] === exact[0][1])
      ? exact[0] : null;
  }
  const suffix = clean.match(STATE_SUFFIX);
  if (!suffix) return null;
  const [, name, state] = suffix;
  const uf = STATE_NAMES[state] ?? state.toUpperCase();
  const alias = CITY_ALIASES[name] && citiesByKey.get(CITY_ALIASES[name]);
  if (alias) return alias[1] === uf ? alias : null;
  const matches = citiesByName.get(name)?.filter(city => city[1] === uf);
  return matches?.length === 1 ? matches[0] : null;
}

/** Extrai apenas UF explícito, inclusive estado por extenso; conflitos retornam null. */
export function extractUFFromText(text: string | null | undefined): string | null {
  if (!text) return null;
  const clean = normalizeKey(text);
  const ufs = new Set([...text.normalize("NFC").matchAll(new RegExp(`(?:^|[^\\p{L}])(${BRAZIL_UFS.join("|")})(?=$|[^\\p{L}])`, "giu"))]
    .map(match => match[1].toUpperCase()));
  // Nome de município contendo estado não é indicação desse UF (Santa Bárbara do Pará).
  if (!citiesByName.has(clean) || STATE_NAMES[clean]) {
    const parts = text.split(/[,;/|]|\s[-–—]\s/).map(normalizeKey);
    for (let i = 0; i < parts.length; i++) {
      const state = STATE_NAMES[parts[i]];
      if (state && !(i === 0 && parts.length > 1 && citiesByName.has(parts[i]))) ufs.add(state);
    }
    const suffix = clean.match(STATE_SUFFIX);
    if (suffix && citiesByName.has(suffix[1])) ufs.add(STATE_NAMES[suffix[2]] ?? suffix[2].toUpperCase());
  }
  return ufs.size === 1 ? [...ufs][0] : null;
}

/** Inferência legada por prefixo de CEP. Não usada para resolver a origem da expansão. */
const CEP_RANGES: Array<[number, number, string]> = [
  [1, 19, "SP"], [20, 28, "RJ"], [29, 29, "ES"], [30, 39, "MG"],
  [40, 48, "BA"], [49, 49, "SE"], [50, 56, "PE"], [57, 57, "AL"],
  [58, 58, "PB"], [59, 59, "RN"], [60, 63, "CE"],
  [64, 65, "PI"], [66, 68, "MA"],
  [70, 72, "DF"], [73, 76, "GO"], [77, 77, "TO"],
  [78, 78, "MT"], [79, 79, "MS"],
  [80, 87, "PR"], [88, 89, "SC"], [90, 99, "RS"],
];
export function ufFromCep(cep: string | null | undefined): string | null {
  if (!cep) return null;
  const prefix = parseInt(String(cep).replace(/\D/g, "").slice(0, 2), 10);
  if (isNaN(prefix)) return null;
  if (prefix === 69) return null;
  for (const [lo, hi, uf] of CEP_RANGES) {
    if (prefix >= lo && prefix <= hi) return uf;
  }
  return null;
}

/** Validação de plausibilidade para o extrator; expansão exige município da base. */
export function isValidCityName(raw: string | null | undefined): boolean {
  if (!raw) return false;
  const s = raw.replace(/^[·\s\-–—]+/, "").replace(/[·\s\-–—]+$/, "").trim();
  if (s.length < 3 || s.length > 50 || /\d/.test(s)) return false;
  if (citiesByName.has(normalizeKey(s))) return true;
  if (LOGRADOURO_PREFIX.test(s)) return false;
  if (new RegExp(`^(?:${BRAZIL_UFS.join("|")})$`, "i").test(s)) return false;
  if (/^(?:centro|bairro|jardim|sala|andar|bloco|loja|galp[aã]o|torre|edif[ií]cio|condom[ií]nio|shoppings?)\b/i.test(s)) return false;
  return true;
}

function distanceKm(a: Municipality, b: Municipality): number {
  const radians = Math.PI / 180;
  const lat = (b[2] - a[2]) * radians;
  const lng = (b[3] - a[3]) * radians;
  const h = Math.sin(lat / 2) ** 2
    + Math.cos(a[2] * radians) * Math.cos(b[2] * radians) * Math.sin(lng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(Math.min(1, h)));
}

/** Municípios do mesmo UF em ordem de distância à origem resolvida, sem teto de dez. */
export function getNeighboringCities(region: string): string[] {
  return computeExpansionCandidates({
    regions: [region], cityCounts: new Map(), alreadySearched: new Set(), limit: MUNICIPALITIES.length,
  });
}

/** Fallback de busca não muda, substitui nem amplia o nicho solicitado. */
export function proximitySearchTerm(niche: string, region: string): string {
  return `${niche.trim()} perto de ${region.trim()}`;
}

/**
 * API pura preservada. `regions` são as origens solicitadas, nunca os destinos expandidos.
 * Ranking: menor distância a uma origem elegível (mesmo UF por padrão, ou qualquer UF até
 * `maxDistanceKm` quando `allowCrossUf: true`); empate por nome canônico + UF.
 * Quando a região é um estado explícito (ex.: "Espírito Santo"), a capital serve como âncora
 * de coordenadas sem ser marcada como já buscada, vindo como 1ª candidata da expansão.
 * `cityCounts` permanece compatível, mas frequência/endereço não comprova proximidade
 * nem autoriza uma origem ambígua. Sem resolução segura, o engine usa proximidade.
 */
export function computeExpansionCandidates(opts: {
  regions: string[];
  cityCounts: Map<string, number>;
  alreadySearched: Set<string>;
  limit: number;
  allowCrossUf?: boolean;
  maxDistanceKm?: number;
}): string[] {
  const { regions, alreadySearched, limit } = opts;
  const allowCrossUf = opts.allowCrossUf === true;
  if (!Number.isFinite(limit) || limit < 1) return [];
  if (opts.maxDistanceKm !== undefined && (!Number.isFinite(opts.maxDistanceKm) || opts.maxDistanceKm < 0)) {
    return [];
  }
  const effectiveMaxDistanceKm = opts.maxDistanceKm !== undefined
    ? opts.maxDistanceKm
    : (allowCrossUf ? 400 : Infinity);

  const origins = new Map<string, Municipality>();
  const explicitCityOriginKeys = new Set<string>();
  for (const region of regions) {
    const explicitCity = resolveMunicipality(region);
    if (explicitCity) {
      const key = cityKey(explicitCity);
      origins.set(key, explicitCity);
      explicitCityOriginKeys.add(key);
      continue;
    }
    const clean = normalizeKey(region);
    const isExplicitState = Boolean(STATE_NAMES[clean]) || BRAZIL_UFS.some(u => u.toLowerCase() === clean);
    if (isExplicitState) {
      const uf = STATE_NAMES[clean] || clean.toUpperCase();
      const cap = STATE_CAPITALS[uf];
      const capitalCity = cap ? resolveMunicipality(`${cap} ${uf}`) : null;
      if (capitalCity) origins.set(cityKey(capitalCity), capitalCity);
    }
  }
  if (!origins.size) return [];
  const originList = [...origins.values()];
  const originUFs = new Set(originList.map(city => city[1]));
  const searched = new Set(explicitCityOriginKeys);
  for (const label of [...regions, ...alreadySearched]) {
    const city = resolveMunicipality(label);
    if (city) searched.add(cityKey(city));
    else {
      // Sem UF, homônimos já buscados são excluídos só no escopo das origens válidas.
      for (const match of citiesByName.get(normalizeKey(label)) ?? []) {
        if (originUFs.has(match[1])) searched.add(cityKey(match));
      }
    }
  }
  return MUNICIPALITIES
    .filter(city => (allowCrossUf || originUFs.has(city[1])) && !searched.has(cityKey(city)))
    .map(city => {
      const distanceOrigins = allowCrossUf
        ? originList
        : originList.filter(origin => origin[1] === city[1]);
      return {
        city,
        key: cityKey(city),
        distance: Math.min(...distanceOrigins.map(origin => distanceKm(origin, city))),
      };
    })
    .filter(item => item.distance <= effectiveMaxDistanceKm)
    .sort((a, b) => a.distance - b.distance || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .slice(0, Math.floor(limit))
    .map(({ city }) => `${city[0]} - ${city[1]}`);
}

const MAJOR_CITY_NEIGHBORHOODS: Record<string, ReadonlyArray<string>> = Object.assign(Object.create(null), {
  "campinas sp": ["Cambuí", "Taquaral", "Barão Geraldo", "Jardim Guanabara", "Castelo", "Ouro Verde", "Sousas", "Botafogo"],
  "sao paulo sp": ["Moema", "Pinheiros", "Tatuapé", "Santana", "Vila Mariana", "Santo Amaro", "Lapa", "Itaim Bibi", "Perdizes", "Morumbi"],
  "sao bernardo do campo sp": ["Rudge Ramos", "Baeta Neves", "Paulicéia", "Assunção", "Jordanópolis", "Nova Petrópolis", "Alves Dias"],
  "santo andre sp": ["Jardim", "Vila Assunção", "Campestre", "Parque das Nações", "Vila Pires", "Utinga"],
  "sorocaba sp": ["Campolim", "Mangal", "Santa Rosália", "Trujillo", "Wanel Ville", "Além Ponte", "Éden"],
  "ribeirao preto sp": ["Jardim Paulista", "Ribeirânia", "Nova Aliança", "Campos Elíseos", "Vila Seixas"],
  "guarulhos sp": ["Vila Augusta", "Gopoúva", "Macedo", "Jardim Maia", "Picanço", "Bonsucesso"],
  "sao jose dos campos sp": ["Jardim Aquarius", "Vila Ema", "Vila Adyana", "Jardim Satélite", "Bosque dos Eucaliptos"],
  "osasco sp": ["Vila Yara", "Bela Vista", "Presidente Altino", "Km 18", "Jardim das Flores"],
  "jundiai sp": ["Anhangabaú", "Vila Arens", "Eloy Chaves", "Chácara Urbana", "Ponte São João"],
  "rio de janeiro rj": ["Barra da Tijuca", "Tijuca", "Botafogo", "Copacabana", "Méier", "Campo Grande", "Jacarepaguá"],
  "belo horizonte mg": ["Savassi", "Lourdes", "Pampulha", "Barreiro", "Funcionários", "Buritis", "Sion"],
  "curitiba pr": ["Batel", "Água Verde", "Portão", "Santa Felicidade", "Bigorrilho", "Bacacheri"],
  "vitoria es": ["Praia do Canto", "Jardim da Penha", "Jardim Camburi", "Bento Ferreira", "Enseada do Suá"],
  "vila velha es": ["Praia da Costa", "Itapuã", "Coqueiral de Itaparica", "Glória", "Ibes"],
  "serra es": ["Laranjeiras", "Parque Residencial Laranjeiras", "Jardim Limoeiro", "Jacaraípe"],
  "porto alegre rs": ["Moinhos de Vento", "Bela Vista", "Menino Deus", "Petrópolis", "Passo d'Areia"],
  "goiania go": ["Setor Bueno", "Setor Marista", "Setor Oeste", "Jardim Goiás", "Setor Pedro Ludovico"],
  "brasilia df": ["Asa Sul", "Asa Norte", "Águas Claras", "Taguatinga", "Sudoeste"],
  "salvador ba": ["Pituba", "Caminho das Árvores", "Barra", "Itaigara", "Brotas"],
  "fortaleza ce": ["Aldeota", "Meireles", "Fátima", "Messejana", "Cocó"],
  "recife pe": ["Boa Viagem", "Espinheiro", "Casa Forte", "Graças", "Pina"],
});

/**
 * Gera sub-regiões por bairros para contornar o limite de ~120 resultados centrais do Google Maps
 * e descobrir empresas de bairro (onde o decisor atende diretamente).
 */
export function getNeighborhoodExpansionQueries(
  region: string,
  dynamicBairros?: ReadonlyMap<string, number>,
  alreadySearched?: ReadonlySet<string>,
  limit = 6,
): string[] {
  if (!Number.isFinite(limit) || limit < 1) return [];
  const city = resolveMunicipality(region);
  if (!city) return [];

  const canonicalCity = `${city[0]} - ${city[1]}`;
  const key = cityKey(city);
  const preset = MAJOR_CITY_NEIGHBORHOODS[key] || [];
  const dynamicSorted = dynamicBairros
    ? [...dynamicBairros.entries()]
        .filter(([b]) => {
          const clean = b.trim();
          return clean.length >= 3 && clean.length <= 40 && normalizeKey(clean) !== normalizeKey(city[0]);
        })
        .sort((a, b) => b[1] - a[1])
        .map(([b]) => b.trim())
    : [];

  const normalizedSearched = new Set<string>();
  if (alreadySearched) {
    for (const item of alreadySearched) normalizedSearched.add(normalizeKey(item));
  }

  const candidates: string[] = [];
  const seenBairros = new Set<string>();
  for (const bairro of [...dynamicSorted, ...preset]) {
    const bNorm = normalizeKey(bairro);
    if (!bNorm) continue;
    if (seenBairros.has(bNorm)) continue;
    seenBairros.add(bNorm);
    const fullRegion = `${bairro}, ${canonicalCity}`;
    if (normalizedSearched.has(normalizeKey(fullRegion))) continue;
    candidates.push(fullRegion);
    if (candidates.length >= Math.floor(limit)) break;
  }

  return candidates;
}

/**
 * Expande sub-regiões por bairros para uma lista de regiões que pode conter cidades explícitas
 * e/ou estados (ex.: "Espírito Santo" -> bairros mapeados de Vitória, Vila Velha e Serra
 * combinados com bairros descobertos dinamicamente em `neighborhoodCounts`).
 */
export function getStateNeighborhoodExpansionQueries(
  regions: readonly string[],
  neighborhoodCounts?: ReadonlyMap<string, number>,
  alreadySearched?: ReadonlySet<string>,
  limit = 6,
): string[] {
  if (!Number.isFinite(limit) || limit < 1) return [];
  const maxItems = Math.floor(limit);
  const normalizedSearched = new Set<string>();
  if (alreadySearched) {
    for (const item of alreadySearched) normalizedSearched.add(normalizeKey(item));
  }

  type TargetCity = { city: Municipality; key: string; includeDynamic: boolean; excludeDynamicBairros?: Set<string> };
  const targets: TargetCity[] = [];
  const seenCityKeys = new Set<string>();

  const addTarget = (target: TargetCity): void => {
    if (seenCityKeys.has(target.key)) return;
    seenCityKeys.add(target.key);
    targets.push(target);
  };

  for (const region of regions) {
    const explicitCity = resolveMunicipality(region);
    if (explicitCity) {
      addTarget({ city: explicitCity, key: cityKey(explicitCity), includeDynamic: true });
      continue;
    }
    const clean = normalizeKey(region);
    const isExplicitState = Boolean(STATE_NAMES[clean]) || BRAZIL_UFS.some(u => u.toLowerCase() === clean);
    if (!isExplicitState) continue;
    const uf = STATE_NAMES[clean] || clean.toUpperCase();
    const ufSuffix = ` ${uf.toLowerCase()}`;

    const majorStateCityKeys = Object.keys(MAJOR_CITY_NEIGHBORHOODS).filter(k => k.endsWith(ufSuffix));
    const cap = STATE_CAPITALS[uf];
    const capitalCity = cap ? resolveMunicipality(`${cap} ${uf}`) : null;
    const capitalKey = capitalCity ? cityKey(capitalCity) : "";

    const otherCitiesPresetBairros = new Set<string>();
    for (const key of majorStateCityKeys) {
      if (key === capitalKey) continue;
      for (const bairro of MAJOR_CITY_NEIGHBORHOODS[key] || []) {
        otherCitiesPresetBairros.add(normalizeKey(bairro));
      }
    }

    if (capitalCity) {
      addTarget({
        city: capitalCity,
        key: capitalKey,
        includeDynamic: true,
        excludeDynamicBairros: otherCitiesPresetBairros,
      });
    }
    for (const key of majorStateCityKeys) {
      const city = citiesByKey.get(key);
      if (city) {
        addTarget({ city, key, includeDynamic: false });
      }
    }
  }

  if (!targets.length) return [];

  const queues: string[][] = targets.map(target => {
    let scopedDynamic: ReadonlyMap<string, number> | undefined;
    if (target.includeDynamic && neighborhoodCounts && neighborhoodCounts.size > 0) {
      if (target.excludeDynamicBairros && target.excludeDynamicBairros.size > 0) {
        const filtered = new Map<string, number>();
        for (const [bairro, count] of neighborhoodCounts.entries()) {
          if (!target.excludeDynamicBairros.has(normalizeKey(bairro))) {
            filtered.set(bairro, count);
          }
        }
        scopedDynamic = filtered;
      } else {
        scopedDynamic = neighborhoodCounts;
      }
    }
    const cityLabel = `${target.city[0]} - ${target.city[1]}`;
    const maxPerCity = (MAJOR_CITY_NEIGHBORHOODS[target.key]?.length ?? 0) + (scopedDynamic?.size ?? 0);
    if (maxPerCity < 1) return [];
    return getNeighborhoodExpansionQueries(cityLabel, scopedDynamic, normalizedSearched, maxPerCity);
  });

  const result: string[] = [];
  const emitted = new Set<string>();
  const cursors = queues.map(() => 0);

  while (result.length < maxItems) {
    let progressed = false;
    for (let idx = 0; idx < queues.length && result.length < maxItems; idx++) {
      const q = queues[idx];
      while (cursors[idx] < q.length) {
        const candidate = q[cursors[idx]++];
        const normCandidate = normalizeKey(candidate);
        if (emitted.has(normCandidate) || normalizedSearched.has(normCandidate)) continue;
        emitted.add(normCandidate);
        result.push(candidate);
        progressed = true;
        break;
      }
    }
    if (!progressed) break;
  }

  return result;
}
