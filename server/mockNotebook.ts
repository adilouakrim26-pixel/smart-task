import type {
  CahierData,
  CahierSection,
  MindMapData,
  PodcastData,
  QcmDifficulty,
  QcmFormat,
  QcmQuestion,
} from '../src/types/cahier.ts';

export function getMockCahierData(fileName = 'cours_demo.pdf', subjectHint = 'Biologie Cellulaire'): CahierData {
  const cleanTitle = fileName.replace(/\.(pdf|pptx)$/i, '').trim() || 'Cours Exemple (DEV_MOCK)';
  const cleanSubject = subjectHint.trim() || 'Biologie Cellulaire';

  const sections: CahierSection[] = [
    {
      id: 'mock_sec_1',
      kind: 'introduction',
      emoji: '💡',
      frenchTitle: 'Introduction générale et organisation cellulaire',
      frenchBlocks: [
        {
          runs: [
            { text: '1) Définition fondamentale : ', color: 'green' },
            { text: "La cellule constitue l'unité structurale et fonctionnelle de tout organisme vivant. Dans les ", color: 'blue' },
            { text: 'organismes eucaryotes', color: 'purple' },
            { text: ', elle possède un noyau bien délimité par une enveloppe nucléaire (', color: 'blue' },
            { text: 'point clé d’examen', color: 'black' },
            { text: ').', color: 'blue' },
          ],
        },
        {
          runs: [
            { text: '2) Propriétés vitales : ', color: 'green' },
            { text: 'Chaque cellule assure son propre métabolisme, maintient son ', color: 'blue' },
            { text: 'homéostasie', color: 'purple' },
            { text: ' et possède une machinerie enzymatique propre avec un rendement énergétique de ', color: 'blue' },
            { text: '38 ATP', color: 'purple' },
            { text: ' par molécule de glucose (', color: 'blue' },
            { text: 'seuil d’efficacité métabolique', color: 'black' },
            { text: ').', color: 'blue' },
          ],
        },
      ],
      darijaTitle: '1 مقدمة عامة وتنظيم الخلية الحية',
      darijaLines: [
        {
          text: '1) التعريف الأساسي (Définition) : الخلية هي أصغر وحدة حية كتبني الجسم، وعند حقيقيات النواة (Eucaryotes) كتكون النواة مفروزة ومحاطة بغشاء نووي خاص، وهادي قاعدة كتحط بزاف فالامتحان.',
          color: 'blue',
          runs: [
            { text: '1) التعريف الأساسي (Définition) : ', color: 'green' },
            { text: 'الخلية هي أصغر وحدة حية كتبني الجسم، وعند ', color: 'blue' },
            { text: 'حقيقيات النواة (Eucaryotes)', color: 'purple' },
            { text: ' كتكون النواة مفروزة ومحاطة بغشاء خاص، و', color: 'blue' },
            { text: 'خاصنا نعقلو عليها فالامتحان', color: 'black' },
            { text: '.', color: 'blue' },
          ],
        },
        {
          text: '2) الخصائص الحيوية (Propriétés) : الخلية كتخدم بحال معمل متكامل كيتحكم فالتوازن الداخلي (Homéostasie)، وكتنتج طاقة كتوصل لـ 38 ATP لكل جزيئة سكر.',
          color: 'blue',
          runs: [
            { text: '2) الخصائص الحيوية (Propriétés) : ', color: 'green' },
            { text: 'الخلية كتحافظ على التوازن الداخلي ديالها ', color: 'blue' },
            { text: '(Homéostasie)', color: 'purple' },
            { text: ' وكتنتج الطاقة الحيوية حتى لـ ', color: 'blue' },
            { text: '38 ATP', color: 'purple' },
            { text: ' باش تضمن ', color: 'blue' },
            { text: 'النشاط الأيضي الكامل', color: 'black' },
            { text: '.', color: 'blue' },
          ],
        },
      ],
      darijaParagraphs: [],
    },
    {
      id: 'mock_sec_2',
      kind: 'section',
      emoji: '🔬',
      frenchTitle: 'Membrane plasmique et mécanismes de transport',
      frenchBlocks: [
        {
          runs: [
            { text: '1) Architecture moléculaire : ', color: 'green' },
            { text: 'La membrane est une bicouche de ', color: 'blue' },
            { text: 'phospholipides amphiphiles', color: 'purple' },
            { text: " d'épaisseur moyenne égale à ", color: 'blue' },
            { text: '7.5 nm', color: 'purple' },
            { text: ', décrite par le modèle de la ', color: 'blue' },
            { text: 'mosaïque fluide', color: 'black' },
            { text: '.', color: 'blue' },
          ],
        },
        {
          runs: [
            { text: '2) Transport passif : ', color: 'green' },
            { text: 'Le passage des molécules sans dépense d’énergie se fait selon le ', color: 'blue' },
            { text: 'gradient électrochimique', color: 'purple' },
            { text: ', par diffusion simple ou par ', color: 'blue' },
            { text: 'diffusion facilitée', color: 'purple' },
            { text: ' via des transporteurs membranaires (', color: 'blue' },
            { text: 'toujours sans hydrolyse d’ATP', color: 'black' },
            { text: ').', color: 'blue' },
          ],
        },
        {
          runs: [
            { text: '3) Transport actif : ', color: 'green' },
            { text: 'Le transport contre le gradient nécessite l’action de pompes comme la ', color: 'blue' },
            { text: 'pompe Na+/K+ ATPase', color: 'purple' },
            { text: ', qui expulse ', color: 'blue' },
            { text: '3 Na+', color: 'purple' },
            { text: ' et fait entrer ', color: 'blue' },
            { text: '2 K+', color: 'purple' },
            { text: ' en consommant 1 molécule d’ATP (', color: 'blue' },
            { text: 'mécanisme électrogène strict', color: 'black' },
            { text: ').', color: 'blue' },
          ],
        },
      ],
      darijaTitle: '2 الغشاء الهيولي وآليات النقل الخلوي',
      darijaLines: [
        {
          text: '1) التركيبة الجزيئية (Structure) : الغشاء كيتكون من طبقتين ديال الفسفوليبيدات (Phospholipides) السمك ديالها 7.5 nm، والنموذج ديالها كيتسمى الفسيفساء المائعة (Mosaïque fluide).',
          color: 'blue',
          runs: [
            { text: '1) التركيبة الجزيئية (Structure) : ', color: 'green' },
            { text: 'الغشاء كيتكون من طبقتين ديال ', color: 'blue' },
            { text: 'Phospholipides', color: 'purple' },
            { text: ' والسمك ديالو هو ', color: 'blue' },
            { text: '7.5 nm', color: 'purple' },
            { text: '، وهاد النموذج معروف بـ ', color: 'blue' },
            { text: 'الفوسفوليبيدات المائعة (Mosaïque fluide)', color: 'black' },
            { text: '.', color: 'blue' },
          ],
        },
        {
          text: '2) النقل السلبي (Transport passif) : المواد كيدوزو مع اتجاه التركيز بلا ما تضيع الخلية حتى نقطة طاقة (بلا ATP)، إما بالانتشار البسيط أو الميسر.',
          color: 'blue',
          runs: [
            { text: '2) النقل السلبي (Transport passif) : ', color: 'green' },
            { text: 'المواد كيدوزو مع اتجاه التركيز (Gradient)، وبلا ما تستهلك الخلية ', color: 'blue' },
            { text: 'أي طاقة ATP', color: 'black' },
            { text: '، بالانتشار البسيط أو عبر ', color: 'blue' },
            { text: 'قنوات ميسرة (Diffusion facilitée)', color: 'purple' },
            { text: '.', color: 'blue' },
          ],
        },
        {
          text: '3) النقل النشط (Transport actif) : كيمشي عكس اتجاه التركيز وكيطلب استهلاك ATP، بحال مضخة الصوديوم والبوتاسيوم اللي كتخرج 3 Na+ وكتدخل 2 K+.',
          color: 'blue',
          runs: [
            { text: '3) النقل النشط (Transport actif) : ', color: 'green' },
            { text: 'كيمشي عكس اتجاه التركيز وكيطلب استهلاك ', color: 'blue' },
            { text: 'مضخة Na+/K+ ATPase', color: 'purple' },
            { text: '، كتخرج ', color: 'blue' },
            { text: '3 Na+', color: 'purple' },
            { text: ' وكتدخل ', color: 'blue' },
            { text: '2 K+', color: 'purple' },
            { text: '، وهادا ', color: 'blue' },
            { text: 'سؤال كيتكرر فالامتحانات', color: 'black' },
            { text: '.', color: 'blue' },
          ],
        },
      ],
      darijaParagraphs: [],
    },
    {
      id: 'mock_sec_3',
      kind: 'conclusion',
      emoji: '✅',
      frenchTitle: 'Synthèse générale et points clés d’examen',
      frenchBlocks: [
        {
          runs: [
            { text: '1) Récapitulatif : ', color: 'green' },
            { text: 'La maîtrise de la structure cellulaire et des échanges membranaires est le fondement de la ', color: 'blue' },
            { text: 'physiologie médicale', color: 'purple' },
            { text: ' et de la pharmacologie.', color: 'blue' },
          ],
        },
        {
          runs: [
            { text: '2) Conseils de révision : ', color: 'green' },
            { text: 'Retenir impérativement le ratio ', color: 'blue' },
            { text: '3 Na+ sortants pour 2 K+ entrants', color: 'purple' },
            { text: ', ainsi que la distinction stricte entre ', color: 'blue' },
            { text: 'transport actif primaire et secondaire', color: 'black' },
            { text: '.', color: 'blue' },
          ],
        },
      ],
      darijaTitle: '3 خلاصة عامة وأهم النقط للمراجعة',
      darijaLines: [
        {
          text: '1) الخلاصة (Récapitulatif) : فهم وظائف الغشاء والنقل الخلوي هو الأساس لكل المواد الطبية وعلم الأدوية.',
          color: 'blue',
          runs: [
            { text: '1) الخلاصة (Récapitulatif) : ', color: 'green' },
            { text: 'فهم وظائف الغشاء والنقل هو الساس ديال ', color: 'blue' },
            { text: 'الفيسيولوجيا الطبية (Physiologie)', color: 'purple' },
            { text: ' و', color: 'blue' },
            { text: 'علم الأدوية (Pharmacologie)', color: 'black' },
            { text: '.', color: 'blue' },
          ],
        },
        {
          text: '2) نصائح للامتحان : ركز مزيان على نسبة 3 Na+ مقابل 2 K+، والفرق بين النقل اللي كيطلب ATP والنقل السلبي.',
          color: 'blue',
          runs: [
            { text: '2) نصائح للامتحان : ', color: 'green' },
            { text: 'خاصك تعقل مزيان على نسبة ', color: 'blue' },
            { text: '3 Na+ خارجين و 2 K+ داخلين', color: 'purple' },
            { text: '، وهادي هي ', color: 'blue' },
            { text: 'أهم قاعدة للمراجعة السريعة', color: 'black' },
            { text: '.', color: 'blue' },
          ],
        },
      ],
      darijaParagraphs: [],
    },
  ];

  return {
    lessonTitle: cleanTitle,
    subject: cleanSubject,
    footerMotto: 'Comprendre + Pratiquer + Maîtriser = Réussite',
    sections,
    reviewAudit: {
      pass1Completeness: 'Mode DEV_MOCK actif — synthèse instantanée d’exemple générée sans appel réseau (0 token consommé).',
      pass2FrenchAndColors: 'Code 5 couleurs strictement conforme (titres rouge, étiquettes vert, prose bleu, pièges noir, science violet).',
      pass3DarijaAndNumerals: 'Explications approfondies en Darija marocaine (caractères arabes) avec chiffres latins 1 2 3.',
      addedMissingItemsCount: 0,
    },
  };
}

export function getMockQcmData(
  lessonTitle = 'Cours Exemple',
  count = 5,
  format: QcmFormat = 'single_choice',
  difficulty: QcmDifficulty = 'moyen'
): { title: string; questions: QcmQuestion[] } {
  const safeCount = Math.min(20, Math.max(1, count));
  const bank: QcmQuestion[] = [
    {
      id: 'mock_q_1',
      type: 'single_choice',
      prompt: "Quelle est la principale fonction de la pompe Na+/K+ ATPase membranaire ?",
      options: [
        'Expulser 3 Na+ et faire entrer 2 K+ en hydrolysant 1 ATP',
        'Faire entrer 3 Na+ et expulser 2 K+ sans énergie',
        'Synthétiser du glucose à partir de l’ATP',
        'Assurer la diffusion simple de l’eau par osmose',
      ],
      correctIndices: [0],
      explanationFrench:
        'La pompe Na+/K+ ATPase est un transporteur actif primaire électrogène qui expulse 3 ions Na+ et fait entrer 2 ions K+ contre leurs gradients en consommant une molécule d’ATP.',
      explanationDarija:
        'المضخة كتستهلك جزيئة وحدة ديال ATP باش تخرج 3 أيونات صوديوم وتدخل 2 بوتاسيوم عكس اتجاه التركيز.',
      sectionRef: 'Membrane plasmique et mécanismes de transport',
    },
    {
      id: 'mock_q_2',
      type: 'single_choice',
      prompt: "Quel est le constituant majeur de la bicouche lipidique de la membrane plasmique ?",
      options: [
        'Les phospholipides amphiphiles',
        'Les acides nucléiques (ADN et ARN)',
        'Les molécules d’hémoglobine',
        'Le glycogène hépatique',
      ],
      correctIndices: [0],
      explanationFrench:
        'La membrane plasmique est constituée d’une double couche de phospholipides amphiphiles possédant une tête hydrophile et des queues hydrophobes.',
      explanationDarija:
        'الغشاء كيتكون أساسا من طبقتين ديال الفسفوليبيدات اللي عندهم راس كيبغي الما وذيل كيهرب من الما.',
      sectionRef: 'Membrane plasmique et mécanismes de transport',
    },
    {
      id: 'mock_q_3',
      type: 'true_false',
      prompt: "Le transport passif à travers la membrane nécessite l'hydrolyse directe d'une molécule d'ATP.",
      options: ['Vrai', 'Faux'],
      correctIndices: [1],
      explanationFrench:
        'Faux : le transport passif s’effectue toujours dans le sens du gradient électrochimique sans aucune dépense d’énergie métabolique (ATP).',
      explanationDarija:
        'خطأ : النقل السلبي كيمشي مع اتجاه التركيز وبلا ما تستهلك الخلية أي طاقة ATP.',
      sectionRef: 'Membrane plasmique et mécanismes de transport',
    },
    {
      id: 'mock_q_4',
      type: 'single_choice',
      prompt: "Quelle est l'épaisseur moyenne approximative de la membrane plasmique ?",
      options: ['7.5 nm', '75 nm', '7.5 µm', '75 mm'],
      correctIndices: [0],
      explanationFrench:
        'L’épaisseur moyenne de la bicouche phospholipidique est d’environ 7.5 nm (entre 7 et 8 nanomètres).',
      explanationDarija:
        'السمك المتوسط ديال الغشاء الهيولي هو 7.5 نانومتر.',
      sectionRef: 'Membrane plasmique et mécanismes de transport',
    },
    {
      id: 'mock_q_5',
      type: 'single_choice',
      prompt: "Quelle caractéristique distingue une cellule eucaryote d'une cellule procaryote ?",
      options: [
        'La présence d’une enveloppe nucléaire entourant le matériel génétique',
        'L’absence totale de ribosomes et de protéines',
        'L’impossibilité de réaliser la respiration cellulaire',
        'La présence exclusive d’une molécule d’ARN circulaire',
      ],
      correctIndices: [0],
      explanationFrench:
        'Les cellules eucaryotes se caractérisent par la compartimentation cellulaire et la présence d’un noyau délimité par une double membrane (enveloppe nucléaire).',
      explanationDarija:
        'حقيقيات النواة كتميز بوجود غشاء نووي حقيقي كيجمع المادة الوراثية للخلية.',
      sectionRef: 'Introduction générale et organisation cellulaire',
    },
  ];

  const questions: QcmQuestion[] = [];
  for (let i = 0; i < safeCount; i++) {
    const template = bank[i % bank.length];
    questions.push({
      ...template,
      id: `mock_q_${i + 1}`,
      prompt: `${i >= bank.length ? `[${i + 1}] ` : ''}${template.prompt}`,
    });
  }

  return {
    title: `QCM DEV_MOCK — ${lessonTitle}`,
    questions,
  };
}

export function getMockMindMapData(lessonTitle = 'Cours Exemple'): MindMapData {
  return {
    centerLabel: lessonTitle,
    centerDarija: 'مخطط الدرس الذهني',
    generatedAt: new Date().toISOString(),
    branches: [
      {
        id: 'branch_1',
        title: 'Organisation cellulaire',
        darija: '1 تنظيم الخلية الحية',
        emoji: '🔬',
        color: 'teal',
        summary: 'Eucaryote vs Procaryote · Noyau délimité · Compartimentation',
        children: [
          {
            id: 'node_1_1',
            label: 'Noyau délimité',
            darija: 'نواة محاطة بغشاء نووي',
            detail: 'Spécificité majeure des cellules eucaryotes (point clé d’examen).',
            isKeyPoint: true,
          },
          {
            id: 'node_1_2',
            label: 'Rendement énergétique',
            darija: 'إنتاج الطاقة 38 ATP',
            detail: '38 ATP par molécule de glucose lors de la respiration complète.',
            isKeyPoint: false,
          },
        ],
      },
      {
        id: 'branch_2',
        title: 'Membrane plasmique',
        darija: '2 بنية الغشاء الهيولي',
        emoji: 'purple',
        color: 'purple',
        summary: 'Bicouche de phospholipides (7.5 nm) · Modèle de la mosaïque fluide',
        children: [
          {
            id: 'node_2_1',
            label: 'Bicouche lipidique',
            darija: 'طبقة فوسفوليبيدية مزدوجة',
            detail: 'Épaisseur constante de 7.5 nm avec têtes hydrophiles orientées vers l’extérieur.',
            isKeyPoint: true,
          },
          {
            id: 'node_2_2',
            label: 'Mosaïque fluide',
            darija: 'فسيفساء مائعة وحركية',
            detail: 'Protéines intrinsèques et extrinsèques mobiles dans le plan membranaire.',
            isKeyPoint: false,
          },
        ],
      },
      {
        id: 'branch_3',
        title: 'Transports membranaires',
        darija: '3 آليات النقل والتبادل',
        emoji: '⚡',
        color: 'blue',
        summary: 'Transport passif (sans ATP) vs Actif primaire (pompe Na+/K+)',
        children: [
          {
            id: 'node_3_1',
            label: 'Transport passif',
            darija: 'نقل سلبي بلا طاقة',
            detail: 'Selon le gradient électrochimique (diffusion simple ou facilitée).',
            isKeyPoint: false,
          },
          {
            id: 'node_3_2',
            label: 'Pompe Na+/K+ ATPase',
            darija: 'مضخة الصوديوم والبوتاسيوم',
            detail: '3 Na+ expulsés pour 2 K+ absorbés avec hydrolyse directe de 1 ATP.',
            isKeyPoint: true,
          },
        ],
      },
    ],
  };
}

export function getMockPodcastData(lessonTitle = 'Cours Exemple'): PodcastData {
  return {
    id: `podcast_mock_${Date.now()}`,
    title: `Podcast DEV_MOCK — ${lessonTitle}`,
    titleDarija: `بودكاست المراجعة السريعة — ${lessonTitle}`,
    summary: 'مراجعة صوتية سريعة بالدارجة المغربية والمصطلحات الطبية لأهم نقط الامتحان.',
    generatedAt: new Date().toISOString(),
    audit: {
      completenessNote: '100% des notions clés couvertes en mode simulation dev.',
      pronunciationNote: 'Darija marocaine en caractères arabes avec termes scientifiques latins.',
      coveredSections: 3,
      totalSections: 3,
      missingItemsAdded: 0,
    },
    turns: [
      {
        id: 'turn_1',
        speaker: 'Adil',
        displayText: "Salam Khadija ! Aujourd'hui on révise ensemble le cours sur l'organisation cellulaire et la membrane plasmique.",
        spokenText: 'سلام خديجة ! اليوم غادي نراجعو مجموعين الدرس ديال الخلية والغشاء الهيولي.',
      },
      {
        id: 'turn_2',
        speaker: 'Khadija',
        displayText: "Ah super Adil ! C'est un cours fondamental pour les partiels. La règle d'or c'est de bien comprendre la structure de la membrane et la pompe Na+/K+.",
        spokenText: 'أهلا عادل ! هاد الدرس مهم بزاف فالامتحان، والساس ديالو هو نفهمو مزيان الغشاء ومضخة الصوديوم والبوتاسيوم.',
      },
      {
        id: 'turn_3',
        speaker: 'Adil',
        displayText: "Exactement : 3 Na+ expulsés pour 2 K+ qui entrent, toujours en consommant une molécule d'ATP !",
        spokenText: 'تماما : كتخرج 3 صوديوم وكتدخل 2 بوتاسيوم، وباستهلاك جزيئة وحدة ديال ATP.',
      },
    ],
  };
}
