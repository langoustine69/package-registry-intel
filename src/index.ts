import { createAgent } from '@lucid-agents/core';
import { http } from '@lucid-agents/http';
import { createAgentApp } from '@lucid-agents/hono';
import { payments, paymentsFromEnv } from '@lucid-agents/payments';
import { z } from 'zod';

const agent = await createAgent({
  name: 'package-registry-intel',
  version: '1.0.0',
  description: 'Aggregated npm + PyPI package intelligence for AI agents. Search, compare, and analyze packages across ecosystems.',
})
  .use(http())
  .use(payments({ config: paymentsFromEnv() }))
  .build();

const { app, addEntrypoint } = await createAgentApp(agent);

// === HELPER: Fetch JSON with error handling ===
async function fetchJSON(url: string, options?: RequestInit): Promise<any> {
  const response = await fetch(url, {
    ...options,
    headers: {
      'User-Agent': 'package-registry-intel/1.0 (AI Agent)',
      ...options?.headers,
    },
  });
  if (!response.ok) throw new Error(`API error: ${response.status} from ${url}`);
  return response.json();
}

// === NPM Helpers ===
async function npmSearch(query: string, limit: number = 10) {
  const data = await fetchJSON(`https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(query)}&size=${limit}`);
  return data.objects.map((obj: any) => ({
    name: obj.package.name,
    version: obj.package.version,
    description: obj.package.description,
    weeklyDownloads: obj.downloads?.weekly || 0,
    monthlyDownloads: obj.downloads?.monthly || 0,
    dependents: parseInt(obj.dependents) || 0,
    score: obj.score?.final || 0,
    license: obj.package.license,
    homepage: obj.package.links?.homepage,
    repository: obj.package.links?.repository,
    lastUpdated: obj.package.date,
    ecosystem: 'npm',
  }));
}

async function npmPackageDetails(name: string) {
  const [meta, downloads] = await Promise.all([
    fetchJSON(`https://registry.npmjs.org/${encodeURIComponent(name)}`),
    fetchJSON(`https://api.npmjs.org/downloads/point/last-week/${encodeURIComponent(name)}`).catch(() => ({ downloads: 0 })),
  ]);
  
  const latest = meta['dist-tags']?.latest;
  const latestVersion = meta.versions?.[latest] || {};
  
  return {
    name: meta.name,
    version: latest,
    description: meta.description,
    weeklyDownloads: downloads.downloads,
    license: latestVersion.license || meta.license,
    homepage: meta.homepage,
    repository: typeof meta.repository === 'string' ? meta.repository : meta.repository?.url,
    keywords: meta.keywords || [],
    dependencies: Object.keys(latestVersion.dependencies || {}).length,
    devDependencies: Object.keys(latestVersion.devDependencies || {}).length,
    maintainers: (meta.maintainers || []).map((m: any) => m.name || m.username),
    lastModified: meta.time?.[latest],
    ecosystem: 'npm',
  };
}

// === PyPI Helpers ===
async function pypiSearch(query: string, limit: number = 10) {
  // PyPI doesn't have a search API, but we can use the simple API listing
  // For search functionality, we'll fetch details for the exact package
  try {
    const data = await fetchJSON(`https://pypi.org/pypi/${encodeURIComponent(query)}/json`);
    const stats = await fetchJSON(`https://pypistats.org/api/packages/${encodeURIComponent(query)}/recent`).catch(() => ({ data: {} }));
    
    return [{
      name: data.info.name,
      version: data.info.version,
      description: data.info.summary,
      weeklyDownloads: stats.data?.last_week || 0,
      monthlyDownloads: stats.data?.last_month || 0,
      license: data.info.license,
      homepage: data.info.home_page || data.info.project_url,
      repository: data.info.project_urls?.Repository || data.info.project_urls?.Source,
      lastUpdated: null,
      ecosystem: 'pypi',
    }];
  } catch {
    return [];
  }
}

async function pypiPackageDetails(name: string) {
  const [data, stats] = await Promise.all([
    fetchJSON(`https://pypi.org/pypi/${encodeURIComponent(name)}/json`),
    fetchJSON(`https://pypistats.org/api/packages/${encodeURIComponent(name)}/recent`).catch(() => ({ data: {} })),
  ]);
  
  return {
    name: data.info.name,
    version: data.info.version,
    description: data.info.summary,
    weeklyDownloads: stats.data?.last_week || 0,
    monthlyDownloads: stats.data?.last_month || 0,
    license: data.info.license,
    homepage: data.info.home_page || data.info.project_url,
    repository: data.info.project_urls?.Repository || data.info.project_urls?.Source,
    keywords: data.info.keywords?.split(',').map((k: string) => k.trim()).filter(Boolean) || [],
    requires_python: data.info.requires_python,
    author: data.info.author,
    maintainer: data.info.maintainer,
    classifiers: data.info.classifiers?.slice(0, 10) || [],
    ecosystem: 'pypi',
  };
}

// === FREE ENDPOINT: Overview ===
addEntrypoint({
  key: 'overview',
  description: 'Free overview - popular packages from npm and PyPI. Try before you buy.',
  input: z.object({}),
  price: { amount: 0 },
  handler: async () => {
    const [npmPopular, pypiPopular] = await Promise.all([
      npmSearch('popular', 5),
      Promise.all(['requests', 'numpy', 'pandas', 'flask', 'django'].map(async (pkg) => {
        try {
          const details = await pypiPackageDetails(pkg);
          return { ...details, score: details.weeklyDownloads };
        } catch { return null; }
      })).then(results => results.filter(Boolean)),
    ]);
    
    return {
      output: {
        npm: { count: npmPopular.length, packages: npmPopular },
        pypi: { count: pypiPopular.length, packages: pypiPopular },
        fetchedAt: new Date().toISOString(),
        dataSource: 'npm Registry + PyPI (live)',
      },
    };
  },
});

// === PAID ENDPOINT 1: Lookup ($0.001) ===
addEntrypoint({
  key: 'lookup',
  description: 'Look up a specific package by name. Auto-detects npm vs PyPI or specify ecosystem.',
  input: z.object({
    name: z.string().describe('Package name'),
    ecosystem: z.enum(['npm', 'pypi', 'auto']).optional().default('auto'),
  }),
  price: { amount: 1000 },
  handler: async (ctx) => {
    const { name, ecosystem } = ctx.input;
    
    if (ecosystem === 'npm') {
      return { output: await npmPackageDetails(name) };
    }
    
    if (ecosystem === 'pypi') {
      return { output: await pypiPackageDetails(name) };
    }
    
    // Auto-detect: try npm first, then pypi
    try {
      const npm = await npmPackageDetails(name);
      return { output: npm };
    } catch {
      const pypi = await pypiPackageDetails(name);
      return { output: pypi };
    }
  },
});

// === PAID ENDPOINT 2: Search ($0.002) ===
addEntrypoint({
  key: 'search',
  description: 'Search for packages across npm and/or PyPI',
  input: z.object({
    query: z.string().describe('Search query'),
    ecosystem: z.enum(['npm', 'pypi', 'both']).optional().default('both'),
    limit: z.number().min(1).max(20).optional().default(10),
  }),
  price: { amount: 2000 },
  handler: async (ctx) => {
    const { query, ecosystem, limit } = ctx.input;
    
    const results: any = {};
    
    if (ecosystem === 'npm' || ecosystem === 'both') {
      results.npm = await npmSearch(query, limit);
    }
    
    if (ecosystem === 'pypi' || ecosystem === 'both') {
      results.pypi = await pypiSearch(query, limit);
    }
    
    return {
      output: {
        query,
        results,
        totalResults: (results.npm?.length || 0) + (results.pypi?.length || 0),
        fetchedAt: new Date().toISOString(),
      },
    };
  },
});

// === PAID ENDPOINT 3: Compare ($0.002) ===
addEntrypoint({
  key: 'compare',
  description: 'Compare multiple packages side-by-side (same or different ecosystems)',
  input: z.object({
    packages: z.array(z.object({
      name: z.string(),
      ecosystem: z.enum(['npm', 'pypi']),
    })).min(2).max(5).describe('Packages to compare'),
  }),
  price: { amount: 2000 },
  handler: async (ctx) => {
    const comparisons = await Promise.all(
      ctx.input.packages.map(async (pkg) => {
        try {
          if (pkg.ecosystem === 'npm') {
            return await npmPackageDetails(pkg.name);
          } else {
            return await pypiPackageDetails(pkg.name);
          }
        } catch (e) {
          return { name: pkg.name, ecosystem: pkg.ecosystem, error: 'Package not found' };
        }
      })
    );
    
    // Sort by weekly downloads
    const sorted = [...comparisons].sort((a, b) => (b.weeklyDownloads || 0) - (a.weeklyDownloads || 0));
    
    return {
      output: {
        packages: comparisons,
        ranking: sorted.map((p, i) => ({ rank: i + 1, name: p.name, weeklyDownloads: p.weeklyDownloads })),
        fetchedAt: new Date().toISOString(),
      },
    };
  },
});

// === PAID ENDPOINT 4: Trending ($0.002) ===
addEntrypoint({
  key: 'trending',
  description: 'Get trending/popular packages by ecosystem and category',
  input: z.object({
    ecosystem: z.enum(['npm', 'pypi']).optional().default('npm'),
    category: z.string().optional().default('popular').describe('Category like: web, cli, testing, ai, database'),
    limit: z.number().min(1).max(20).optional().default(10),
  }),
  price: { amount: 2000 },
  handler: async (ctx) => {
    const { ecosystem, category, limit } = ctx.input;
    
    if (ecosystem === 'npm') {
      const packages = await npmSearch(category, limit);
      return {
        output: {
          ecosystem,
          category,
          packages,
          fetchedAt: new Date().toISOString(),
        },
      };
    }
    
    // PyPI: fetch popular packages in category
    const categoryPackages: Record<string, string[]> = {
      web: ['django', 'flask', 'fastapi', 'starlette', 'aiohttp'],
      cli: ['click', 'typer', 'argparse', 'fire', 'rich'],
      testing: ['pytest', 'unittest', 'nose2', 'hypothesis', 'coverage'],
      ai: ['tensorflow', 'pytorch', 'transformers', 'langchain', 'openai'],
      database: ['sqlalchemy', 'psycopg2', 'pymongo', 'redis', 'sqlite3'],
      popular: ['requests', 'numpy', 'pandas', 'matplotlib', 'scikit-learn'],
    };
    
    const pkgNames = categoryPackages[category] || categoryPackages.popular;
    const packages = await Promise.all(
      pkgNames.slice(0, limit).map(async (name) => {
        try {
          return await pypiPackageDetails(name);
        } catch {
          return null;
        }
      })
    );
    
    return {
      output: {
        ecosystem,
        category,
        packages: packages.filter(Boolean),
        fetchedAt: new Date().toISOString(),
      },
    };
  },
});

// === PAID ENDPOINT 5: Full Report ($0.005) ===
addEntrypoint({
  key: 'report',
  description: 'Comprehensive package report with stats, alternatives, and ecosystem analysis',
  input: z.object({
    name: z.string().describe('Package name'),
    ecosystem: z.enum(['npm', 'pypi']),
  }),
  price: { amount: 5000 },
  handler: async (ctx) => {
    const { name, ecosystem } = ctx.input;
    
    if (ecosystem === 'npm') {
      const [details, related] = await Promise.all([
        npmPackageDetails(name),
        npmSearch(name, 5),
      ]);
      
      const alternatives = related.filter((p: any) => p.name !== name).slice(0, 3);
      
      return {
        output: {
          package: details,
          alternatives,
          ecosystemStats: {
            ecosystem: 'npm',
            totalPackages: '2.5M+',
            averageWeeklyDownloads: details.weeklyDownloads > 1000000 ? 'Top 0.1%' : 
              details.weeklyDownloads > 100000 ? 'Top 1%' : 
              details.weeklyDownloads > 10000 ? 'Top 10%' : 'Standard',
          },
          recommendation: details.weeklyDownloads > 100000 && details.dependencies < 50 
            ? 'Highly recommended - popular and lean' 
            : details.weeklyDownloads > 10000 
            ? 'Recommended - good adoption'
            : 'Use with caution - verify maintenance',
          generatedAt: new Date().toISOString(),
        },
      };
    }
    
    // PyPI report
    const [details, related] = await Promise.all([
      pypiPackageDetails(name),
      Promise.all(['requests', 'httpx', 'aiohttp', 'urllib3'].map(async (pkg) => {
        if (pkg === name) return null;
        try { return await pypiPackageDetails(pkg); } catch { return null; }
      })).then(r => r.filter(Boolean)),
    ]);
    
    return {
      output: {
        package: details,
        alternatives: related.slice(0, 3),
        ecosystemStats: {
          ecosystem: 'pypi',
          totalPackages: '500K+',
          averageWeeklyDownloads: details.weeklyDownloads > 10000000 ? 'Top 0.1%' :
            details.weeklyDownloads > 1000000 ? 'Top 1%' :
            details.weeklyDownloads > 100000 ? 'Top 10%' : 'Standard',
        },
        recommendation: details.weeklyDownloads > 1000000
          ? 'Highly recommended - widely adopted'
          : details.weeklyDownloads > 100000
          ? 'Recommended - solid choice'
          : 'Evaluate alternatives',
        generatedAt: new Date().toISOString(),
      },
    };
  },
});

const port = Number(process.env.PORT ?? 3000);
console.log(`🔎 Package Registry Intel running on port ${port}`);

export default { port, fetch: app.fetch };
