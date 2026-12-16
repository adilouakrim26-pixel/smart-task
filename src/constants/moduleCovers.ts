import type { ModuleColorKey } from './defaultModules';

export interface ModuleCoverSpec {
  imageUrl: string;
  gradient: string;
  glowClass?: string;
  swatchClass: string;
  accentText: string;
  objectPositionClass?: string;
}

export const MODULE_COLOR_OPTIONS: {
  key: ModuleColorKey;
  label: string;
  swatchClass: string;
}[] = [
  { key: 'teal', label: 'Turquoise', swatchClass: 'bg-teal-600' },
  { key: 'amber', label: 'Ambre', swatchClass: 'bg-amber-600' },
  { key: 'slate', label: 'Ardoise', swatchClass: 'bg-slate-500' },
  { key: 'emerald', label: 'Émeraude', swatchClass: 'bg-emerald-600' },
  { key: 'violet', label: 'Violet', swatchClass: 'bg-violet-600' },
  { key: 'blue', label: 'Bleu', swatchClass: 'bg-sky-600' },
  { key: 'green', label: 'Vert', swatchClass: 'bg-green-700' },
  { key: 'rose', label: 'Carmin', swatchClass: 'bg-rose-700' },
];

const COVERS: Record<string, ModuleCoverSpec> = {
  anatomie: {
    imageUrl: '/src/assets/images/mod_anatomie_v2_1796686675908.jpg',
    gradient: 'bg-gradient-to-br from-[#072228] via-[#05181d] to-[#030f13]',
    swatchClass: 'bg-teal-600',
    accentText: 'text-teal-700 dark:text-teal-400',
    objectPositionClass: 'object-[80%_center]',
  },
  soins: {
    imageUrl: '/src/assets/images/mod_soins_v2_1796686678195.jpg',
    gradient: 'bg-gradient-to-br from-[#24160a] via-[#180e06] to-[#0e0803]',
    swatchClass: 'bg-amber-600',
    accentText: 'text-amber-700 dark:text-amber-400',
    objectPositionClass: 'object-[80%_center]',
  },
  methodologie: {
    imageUrl: '/src/assets/images/mod_methodologie_v2_1796719174519.jpg',
    gradient: 'bg-gradient-to-br from-[#151b26] via-[#0d121a] to-[#070a10]',
    glowClass: 'bg-[radial-gradient(circle_at_76%_48%,rgba(148,163,184,0.22),transparent_58%)]',
    swatchClass: 'bg-slate-500',
    accentText: 'text-slate-600 dark:text-slate-400',
    objectPositionClass: 'object-[76%_center]',
  },
  psychologie: {
    imageUrl: '/src/assets/images/mod_psycho_v2_1796686680286.jpg',
    gradient: 'bg-gradient-to-br from-[#07241c] via-[#051a14] to-[#030f0b]',
    swatchClass: 'bg-emerald-600',
    accentText: 'text-emerald-700 dark:text-emerald-400',
    objectPositionClass: 'object-[78%_center]',
  },
  santePublique: {
    imageUrl: '/src/assets/images/mod_sante_pub_v3_1796687646885.jpg',
    gradient: 'bg-gradient-to-br from-[#161133] via-[#0e0a23] to-[#070514]',
    swatchClass: 'bg-violet-600',
    accentText: 'text-violet-700 dark:text-violet-400',
    objectPositionClass: 'object-[76%_center]',
  },
  biologie: {
    imageUrl: '/src/assets/images/mod_biologie_v2_1796686684239.jpg',
    gradient: 'bg-gradient-to-br from-[#081b38] via-[#051329] to-[#030a17]',
    swatchClass: 'bg-sky-600',
    accentText: 'text-sky-700 dark:text-sky-400',
    objectPositionClass: 'object-[78%_center]',
  },
  semiologie: {
    imageUrl: '/src/assets/images/mod_semiologie_v3_1796687646937.jpg',
    gradient: 'bg-gradient-to-br from-[#072115] via-[#04170e] to-[#030e09]',
    swatchClass: 'bg-green-700',
    accentText: 'text-green-700 dark:text-green-400',
    objectPositionClass: 'object-[72%_center]',
  },
  atelier: {
    imageUrl: '/src/assets/images/mod_atelier_v2_1796719175492.jpg',
    gradient: 'bg-gradient-to-br from-[#260d17] via-[#19080f] to-[#0c0408]',
    glowClass: 'bg-[radial-gradient(circle_at_76%_48%,rgba(251,113,133,0.22),transparent_58%)]',
    swatchClass: 'bg-rose-700',
    accentText: 'text-rose-700 dark:text-rose-400',
    objectPositionClass: 'object-[76%_center]',
  },
};

const ID_MAP: Record<string, keyof typeof COVERS> = {
  mod_anatomie_physiologie: 'anatomie',
  mod_sciences_infirmieres: 'soins',
  mod_methodologie_travail: 'methodologie',
  mod_psychologie_sociologie: 'psychologie',
  mod_sante_publique_1: 'santePublique',
  mod_sciences_biologiques: 'biologie',
  mod_terminologie_semiologie: 'semiologie',
  __other__: 'atelier',
};

const COLOR_FALLBACK_MAP: Record<ModuleColorKey, keyof typeof COVERS> = {
  teal: 'anatomie',
  amber: 'soins',
  slate: 'methodologie',
  emerald: 'psychologie',
  violet: 'santePublique',
  blue: 'biologie',
  green: 'semiologie',
  rose: 'atelier',
};

function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

export function getModuleCover(
  name: string,
  color: ModuleColorKey = 'rose',
  id?: string
): ModuleCoverSpec {
  if (id && ID_MAP[id]) {
    return COVERS[ID_MAP[id]];
  }

  const lower = normalizeText(name || '');
  if (
    lower.includes('anatomie') ||
    lower.includes('physio') ||
    lower.includes('cardio') ||
    lower.includes('neuro') ||
    lower.includes('osteo')
  ) {
    return COVERS.anatomie;
  }
  if (
    lower.includes('infirmi') ||
    lower.includes('soin') ||
    lower.includes('histoire') ||
    lower.includes('philosoph') ||
    lower.includes('ethique')
  ) {
    return COVERS.soins;
  }
  if (
    lower.includes('psycho') ||
    lower.includes('socio') ||
    lower.includes('communi') ||
    lower.includes('sante mentale')
  ) {
    return COVERS.psychologie;
  }
  if (
    lower.includes('sante publique') ||
    lower.includes('epidemio') ||
    lower.includes('hygiene') ||
    lower.includes('prevention')
  ) {
    return COVERS.santePublique;
  }
  if (
    lower.includes('biolog') ||
    lower.includes('biochim') ||
    lower.includes('microbio') ||
    lower.includes('genet') ||
    lower.includes('cellul') ||
    lower.includes('pharmaco')
  ) {
    return COVERS.biologie;
  }
  if (
    lower.includes('semiolog') ||
    lower.includes('terminolog') ||
    lower.includes('clinique') ||
    lower.includes('examen') ||
    lower.includes('urgence')
  ) {
    return COVERS.semiologie;
  }
  if (
    lower.includes('methodolog') ||
    lower.includes('travail') ||
    lower.includes('preparation') ||
    lower.includes('langue') ||
    lower.includes('francais')
  ) {
    return COVERS.methodologie;
  }

  return COVERS[COLOR_FALLBACK_MAP[color] || 'atelier'];
}

export function splitModuleTitle(rawName: string): {
  kicker: string | null;
  title: string;
} {
  const cleaned = (rawName || '').trim();
  const match = cleaned.match(/^((?:IPS|IFSI|ISSP|ISPITS|S|M|UE)\s*\d+[A-Z]?)\s*[-–—:]\s*(.+)$/i);
  if (match && match[2].trim().length > 0) {
    return {
      kicker: match[1].toUpperCase().replace(/\s+/g, ''),
      title: match[2].trim(),
    };
  }
  return { kicker: null, title: cleaned };
}
