import { describe, it, expect } from "vitest";
import { extractLocation } from "@/lib/lead-intelligence";
import {
  getNeighboringCities,
  isValidCityName,
  extractUFFromText,
  ufFromCep,
  computeExpansionCandidates,
  getStateNeighborhoodExpansionQueries,
  proximitySearchTerm,
} from "@/lib/geo-regions";

describe("geo-regions & extractLocation — Expansão municipal offline no Brasil", () => {
  it("extractUFFromText identifica corretamente as siglas de estado", () => {
    expect(extractUFFromText("Belo Horizonte - MG")).toBe("MG");
    expect(extractUFFromText("São Paulo - SP")).toBe("SP");
    expect(extractUFFromText("Salvador, BA")).toBe("BA");
    expect(extractUFFromText("Patos de Minas MG")).toBe("MG");
    expect(extractUFFromText("Porto Alegre / RS")).toBe("RS");
    expect(extractUFFromText("Av. Brasil, 100")).toBe(null);
  });

  it("Belo Horizonte retorna cidades vizinhas reais da Grande BH no mesmo estado", () => {
    const bhNeighbors = getNeighboringCities("Belo Horizonte");
    expect(bhNeighbors).toContain("Contagem - MG");
    expect(bhNeighbors).toContain("Betim - MG");
    expect(bhNeighbors).toContain("Nova Lima - MG");
    expect(bhNeighbors).toContain("Santa Luzia - MG");

    const bhShort = getNeighboringCities("BH");
    expect(bhShort).toContain("Contagem - MG");
    expect(bhShort).toContain("Betim - MG");

    const bhFull = getNeighboringCities("Belo Horizonte - MG");
    expect(bhFull).toContain("Contagem - MG");
  });

  it("capitais resolvidas têm municípios próximos do mesmo UF, com DF isolado", () => {
    // Sudeste
    expect(getNeighboringCities("São Paulo")).toContain("Guarulhos - SP");
    expect(getNeighboringCities("Rio de Janeiro")).toContain("Niterói - RJ");
    expect(getNeighboringCities("Vitória")).toContain("Vila Velha - ES");
    expect(getNeighboringCities("Campinas")).toContain("Paulínia - SP");

    // Sul
    expect(getNeighboringCities("Curitiba")).toContain("São José dos Pinhais - PR");
    expect(getNeighboringCities("Porto Alegre")).toContain("Canoas - RS");
    expect(getNeighboringCities("Florianópolis")).toContain("São José - SC");

    // O DF não tem outro município; bairros/regiões administrativas não viram cidades.
    expect(getNeighboringCities("Brasília")).toEqual([]);
    // Centro-Oeste
    expect(getNeighboringCities("Goiânia")).toContain("Aparecida de Goiânia - GO");
    expect(getNeighboringCities("Cuiabá")).toContain("Várzea Grande - MT");

    // Nordeste
    expect(getNeighboringCities("Salvador")).toContain("Lauro de Freitas - BA");
    expect(getNeighboringCities("Recife")).toContain("Olinda - PE");
    expect(getNeighboringCities("Fortaleza")).toContain("Caucaia - CE");

    // Norte
    expect(getNeighboringCities("Manaus")).toContain("Iranduba - AM");
    // Belém também existe em AL e PB: a capital precisa de UF explícito.
    expect(getNeighboringCities("Belém - PA")).toContain("Ananindeua - PA");
    expect(getNeighboringCities("Belém")).toEqual([]);
  });

  it("isValidCityName rejeita nomes de ruas, avenidas e logradouros", () => {
    expect(isValidCityName("· Av. Amazonas")).toBe(false);
    expect(isValidCityName("Av. Amazonas")).toBe(false);
    expect(isValidCityName("Avenida Amazonas")).toBe(false);
    expect(isValidCityName("· R. Riachuelo")).toBe(false);
    expect(isValidCityName("Rua Riachuelo")).toBe(false);
    expect(isValidCityName("R. Francisco Dumont")).toBe(false);
    expect(isValidCityName("Praça Sete")).toBe(false);
    expect(isValidCityName("Rodovia BR-040")).toBe(false);
    expect(isValidCityName("Alameda da Serra")).toBe(false);
    expect(isValidCityName("Centro")).toBe(false);
    expect(isValidCityName("MG")).toBe(false);
    expect(isValidCityName("AM")).toBe(false);
    expect(isValidCityName("SP")).toBe(false);
    expect(isValidCityName("")).toBe(false);
    expect(isValidCityName(null)).toBe(false);
  });

  it("isValidCityName aceita nomes reais de cidades brasileiras (capitais e interior)", () => {
    expect(isValidCityName("Contagem")).toBe(true);
    expect(isValidCityName("Betim")).toBe(true);
    expect(isValidCityName("Nova Lima")).toBe(true);
    expect(isValidCityName("Santa Luzia")).toBe(true);
    expect(isValidCityName("Belo Horizonte")).toBe(true);
    expect(isValidCityName("São Paulo")).toBe(true);
    expect(isValidCityName("Guarulhos")).toBe(true);
    expect(isValidCityName("Patos de Minas")).toBe(true);
    expect(isValidCityName("Juazeiro do Norte")).toBe(true);
    expect(isValidCityName("Chapecó")).toBe(true);
    expect(isValidCityName("Sobral")).toBe(true);
  });

  it("extractLocation extrai cidades e estados corretamente de endereços reais", () => {
    const r1 = extractLocation("Av. do Contorno, 455 - Santa Efigênia, Belo Horizonte - MG, 30110-021");
    expect(r1.cidade).toBe("Belo Horizonte");
    expect(r1.estado).toBe("MG");

    const r2 = extractLocation("R. Sete, 123 - Centro, Contagem - MG, 32010-000");
    expect(r2.cidade).toBe("Contagem");
    expect(r2.estado).toBe("MG");

    const r3 = extractLocation("R. São Paulo, 100 - Bairro Alto, Patos de Minas - MG, 38700-000");
    expect(r3.cidade).toBe("Patos de Minas");
    expect(r3.estado).toBe("MG");

    // Endereço truncado do Maps que contém apenas a rua NÃO deve retornar a rua como cidade
    const rRua = extractLocation("· Av. Amazonas, 1234");
    expect(rRua.cidade).toBe(""); // Rua rejeitada como cidade
  });

  it("ufFromCep infere o estado pelo CEP em todo o Brasil", () => {
    expect(ufFromCep("38700-000")).toBe("MG"); // Patos de Minas
    expect(ufFromCep("01310-100")).toBe("SP"); // Av. Paulista
    expect(ufFromCep("20031-050")).toBe("RJ");
    expect(ufFromCep("60115-000")).toBe("CE");
    expect(ufFromCep("80010-000")).toBe("PR");
    expect(ufFromCep("90010-000")).toBe("RS");
    expect(ufFromCep("88010-000")).toBe("SC");
    expect(ufFromCep("69010-000")).toBeNull(); // AM/RR ambíguo → não arrisca
    expect(ufFromCep("")).toBeNull();
    expect(ufFromCep(null)).toBeNull();
  });

  it("proximitySearchTerm monta busca de proximidade", () => {
    expect(proximitySearchTerm("Petshop", "Paracatu - MG")).toBe("Petshop perto de Paracatu - MG");
  });

  it("computeExpansionCandidates: BH conhecido → vizinhas metropolitanas, rua rejeitada", () => {
    const out = computeExpansionCandidates({
      regions: ["Belo Horizonte"],
      cityCounts: new Map([
        ["Av. Amazonas", 10],     // rua — rejeitada
        ["Contagem - MG", 8],
        ["Manaus - AM", 3],       // outro estado — rejeitada
      ]),
      alreadySearched: new Set(["belo horizonte"]),
      limit: 5,
    });
    expect(out).toContain("Contagem - MG");
    expect(out.some(c => c.includes("Amazonas"))).toBe(false);
    expect(out.some(c => c.includes("Manaus"))).toBe(false);
  });

  it("computeExpansionCandidates: município interiorano expande por coordenadas no próprio estado", () => {
    // Paracatu não existia no dicionário legado; a base local cobre o município.
    const out = computeExpansionCandidates({
      regions: ["Paracatu - MG"],
      cityCounts: new Map([
        ["João Pinheiro - MG", 4],   // colhida do painel de detalhes
        ["Unaí - MG", 60],
        ["Cristalina - GO", 9],      // outro estado — rejeitada mesmo colhendo mais
        ["· Rod. BR-040", 7],        // rua com prefixo — rejeitada
      ]),
      alreadySearched: new Set(["paracatu - mg"]),
      limit: 20,
    });
    expect(out).toContain("João Pinheiro - MG");
    expect(out).toContain("Unaí - MG");
    expect(out.some(c => c.includes("GO"))).toBe(false);
    expect(out.some(c => c.includes("Rod"))).toBe(false);
    // Frequência não prova proximidade: a ordem agora usa as coordenadas municipais.
    expect(out.indexOf("João Pinheiro - MG")).toBeLessThan(out.indexOf("Unaí - MG"));
  });

  it("computeExpansionCandidates: evidência sem UF não duplica os municípios da base", () => {
    const out = computeExpansionCandidates({
      regions: ["Sobral"],
      cityCounts: new Map([["Forquilha", 5], ["Massapê", 3]]),
      alreadySearched: new Set(["sobral"]),
      limit: 5,
    });
    expect(out).toContain("Forquilha - CE");
    expect(out).toContain("Massapê - CE");
    expect(new Set(out).size).toBe(out.length);
  });

  it("computeExpansionCandidates: região desconhecida não inventa estado a partir dos resultados", () => {
    const out = computeExpansionCandidates({
      regions: ["Cidade não identificada"],
      cityCounts: new Map([["Barra - BA", 4], ["Petrolândia - PE", 2]]),
      alreadySearched: new Set(["cidade não identificada"]),
      limit: 5,
    });
    expect(out).toEqual([]);
  });

  it("computeExpansionCandidates: não repete cidade já buscada e respeita o limite", () => {
    const out = computeExpansionCandidates({
      regions: ["São Paulo"],
      cityCounts: new Map(),
      alreadySearched: new Set(["sao paulo", "guarulhos - sp"]),
      limit: 2,
    });
    expect(out).not.toContain("Guarulhos - SP");
    expect(out.length).toBeLessThanOrEqual(2);
  });

  it("computeExpansionCandidates: estado por extenso expande ancorado pela capital sem pulá-la", () => {
    const out = computeExpansionCandidates({
      regions: ["Minas Gerais"],
      cityCounts: new Map(),
      alreadySearched: new Set(),
      limit: 5,
    });
    expect(out.length).toBe(5);
    expect(out[0]).toBe("Belo Horizonte - MG");
    for (const city of out) {
      expect(city).toMatch(/- MG$/);
    }
    // Proximidade da capital Belo Horizonte
    expect(out).toContain("Nova Lima - MG");
    expect(out).toContain("Sabará - MG");
  });

  it("computeExpansionCandidates: estado 'Espirito Santo' ou sigla 'ES' traz Vitória - ES como 1ª candidata, mas exclui quando digitada explicitamente", () => {
    const byStateName = computeExpansionCandidates({
      regions: ["Espirito Santo"],
      cityCounts: new Map(),
      alreadySearched: new Set(["espirito santo"]),
      limit: 5,
    });
    expect(byStateName[0]).toBe("Vitória - ES");
    expect(byStateName).toContain("Vila Velha - ES");
    expect(byStateName).toContain("Cariacica - ES");
    expect(byStateName.every(city => city.endsWith(" - ES"))).toBe(true);

    const byStateUf = computeExpansionCandidates({
      regions: ["ES"],
      cityCounts: new Map(),
      alreadySearched: new Set(["es"]),
      limit: 3,
    });
    expect(byStateUf[0]).toBe("Vitória - ES");

    // Após buscar Vitória - ES, ela não se repete
    const afterCapital = computeExpansionCandidates({
      regions: ["Espirito Santo"],
      cityCounts: new Map(),
      alreadySearched: new Set(["espirito santo", "vitoria es"]),
      limit: 5,
    });
    expect(afterCapital).not.toContain("Vitória - ES");
    expect(afterCapital[0]).toBe("Vila Velha - ES");

    // Cidade explícita preserva exclusão normal da origem
    const explicitCapital = computeExpansionCandidates({
      regions: ["Vitória - ES"],
      cityCounts: new Map(),
      alreadySearched: new Set(),
      limit: 5,
    });
    expect(explicitCapital).not.toContain("Vitória - ES");
    expect(explicitCapital[0]).toBe("Vila Velha - ES");

    // Estado + capital explícita também exclui a capital já informada
    const mixed = computeExpansionCandidates({
      regions: ["Espirito Santo", "Vitória - ES"],
      cityCounts: new Map(),
      alreadySearched: new Set(),
      limit: 5,
    });
    expect(mixed).not.toContain("Vitória - ES");
    expect(mixed[0]).toBe("Vila Velha - ES");
  });

  it("computeExpansionCandidates: allowCrossUf expande em anéis por distância (km) sem quebrar default same-UF", () => {
    // Default (allowCrossUf=false) continua estritamente no mesmo UF
    expect(
      computeExpansionCandidates({
        regions: ["Petrolina - PE"],
        cityCounts: new Map(),
        alreadySearched: new Set(),
        limit: 5,
      }),
    ).not.toContain("Juazeiro - BA");
    expect(
      computeExpansionCandidates({
        regions: ["Brasília - DF"],
        cityCounts: new Map(),
        alreadySearched: new Set(),
        limit: 5,
      }),
    ).toEqual([]);

    // Com allowCrossUf=true, vizinho imediato de outro UF vem primeiro
    const petrolinaCross = computeExpansionCandidates({
      regions: ["Petrolina - PE"],
      cityCounts: new Map(),
      alreadySearched: new Set(),
      limit: 3,
      allowCrossUf: true,
    });
    expect(petrolinaCross[0]).toBe("Juazeiro - BA");

    // Brasília - DF com allowCrossUf=true expande pelo entorno em GO
    const brasiliaCross = computeExpansionCandidates({
      regions: ["Brasília - DF"],
      cityCounts: new Map(),
      alreadySearched: new Set(["brasilia df"]),
      limit: 5,
      allowCrossUf: true,
    });
    expect(brasiliaCross.length).toBe(5);
    expect(brasiliaCross[0]).toBe("Valparaíso de Goiás - GO");
    expect(brasiliaCross.every(city => city.endsWith(" - GO"))).toBe(true);

    // Após esgotar todos os municípios do ES, allowCrossUf expande para MG/RJ/BA dentro de maxDistanceKm
    const allEsCities = computeExpansionCandidates({
      regions: ["Espirito Santo"],
      cityCounts: new Map(),
      alreadySearched: new Set(["espirito santo"]),
      limit: 500,
    });
    expect(allEsCities[0]).toBe("Vitória - ES");
    const searchedAllEs = new Set(["espirito santo", ...allEsCities]);

    const cross400 = computeExpansionCandidates({
      regions: ["Espirito Santo"],
      cityCounts: new Map(),
      alreadySearched: searchedAllEs,
      limit: 10,
      allowCrossUf: true,
      maxDistanceKm: 400,
    });
    expect(cross400.length).toBe(10);
    expect(cross400.every(city => !city.endsWith(" - ES"))).toBe(true);
    expect(cross400[0]).toBe("Aimorés - MG");
    expect(cross400[1]).toBe("Mutum - MG");
    expect(cross400).not.toContain("Manaus - AM");

    // Limite de raio estrito (135 km: Aimorés ~120.6km, Mutum ~130.4km; Itueta ~136km fica de fora)
    const cross135 = computeExpansionCandidates({
      regions: ["Espirito Santo"],
      cityCounts: new Map(),
      alreadySearched: searchedAllEs,
      limit: 10,
      allowCrossUf: true,
      maxDistanceKm: 135,
    });
    expect(cross135).toEqual(["Aimorés - MG", "Mutum - MG"]);
  });

  it("getStateNeighborhoodExpansionQueries expande bairros de cidades principais do UF e bairros dinâmicos", () => {
    const esBairros = getStateNeighborhoodExpansionQueries(
      ["Espirito Santo"],
      new Map([["Mata da Praia", 5], ["Praia da Costa", 3]]),
      new Set(),
      15,
    );
    expect(esBairros.some(b => b.includes("Vitória - ES"))).toBe(true);
    expect(esBairros.some(b => b.includes("Vila Velha - ES"))).toBe(true);
    expect(esBairros.some(b => b.includes("Serra - ES"))).toBe(true);
    expect(esBairros).toContain("Mata da Praia, Vitória - ES");
    // Praia da Costa é preset de Vila Velha e não deve ser atribuída erroneamente à Vitória
    expect(esBairros).toContain("Praia da Costa, Vila Velha - ES");
    expect(esBairros).not.toContain("Praia da Costa, Vitória - ES");

    // Respeita alreadySearched (normalizado ou com pontuação/acentos) e limit
    const filtered = getStateNeighborhoodExpansionQueries(
      ["ES"],
      new Map(),
      new Set(["Praia do Canto, Vitória - ES", "praia da costa vila velha es"]),
      4,
    );
    expect(filtered).toHaveLength(4);
    expect(filtered).not.toContain("Praia do Canto, Vitória - ES");
    expect(filtered).not.toContain("Praia da Costa, Vila Velha - ES");

    // Cidade explícita continua funcionando e região desconhecida retorna vazio
    const campinas = getStateNeighborhoodExpansionQueries(["Campinas - SP"], new Map([["Nova Campinas", 2]]), new Set(), 3);
    expect(campinas[0]).toBe("Nova Campinas, Campinas - SP");
    expect(getStateNeighborhoodExpansionQueries(["Cidade Inexistente"], new Map([["Centro", 1]]), new Set(), 5)).toEqual([]);
  });
});
