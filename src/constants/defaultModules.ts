export type ModuleColorKey =
  | 'teal'
  | 'amber'
  | 'slate'
  | 'emerald'
  | 'violet'
  | 'blue'
  | 'green'
  | 'rose';

export interface DefaultModuleSeed {
  id: string;
  name: string;
  color: ModuleColorKey;
  order: number;
}

export const DEFAULT_IPS1_MODULES: DefaultModuleSeed[] = [
  {
    id: 'mod_anatomie_physiologie',
    name: 'IPS1 - Anatomie et physiologie humaine',
    color: 'teal',
    order: 1,
  },
  {
    id: 'mod_sciences_infirmieres',
    name: 'IPS1 - Introduction aux sciences infirmières : Histoire et philosophie',
    color: 'amber',
    order: 2,
  },
  {
    id: 'mod_methodologie_travail',
    name: 'IPS1 - Méthodologie de travail universitaire et préparation aux études',
    color: 'slate',
    order: 3,
  },
  {
    id: 'mod_psychologie_sociologie',
    name: 'IPS1 - Psychologie et sociologie de la santé',
    color: 'emerald',
    order: 4,
  },
  {
    id: 'mod_sante_publique_1',
    name: 'IPS1 - Santé publique 1',
    color: 'violet',
    order: 5,
  },
  {
    id: 'mod_sciences_biologiques',
    name: 'IPS1 - Sciences biologiques',
    color: 'blue',
    order: 6,
  },
  {
    id: 'mod_terminologie_semiologie',
    name: 'IPS1 - Terminologie et sémiologie Médicale',
    color: 'green',
    order: 7,
  },
];
