/**
 * Експорт документу Word за шаблоном task_accident-response-plan.docx
 * (або CDS-шаблоном — обидва мають `{sign}`).
 *
 * Плейсхолдери:
 * - З шару ділянок розмінування (task Minefield BAC CB): task_code, task_name_ukr, oblast, rayon, council, locality, imsma_hazard_code
 * - З шару закладів (Medical facilities): решта 32 плейсхолдери
 * - Додаткові: current_year, created_by_medic, military_medic_group
 * - Підпис: текстова фігура з текстом `sign` замінюється сканом підпису
 *   медика (created_by_medic); якщо підпису немає в `public/signatures/`,
 *   текст прибирається
 */

import { saveAs } from 'file-saver';
import PizZip from 'pizzip';
import type { FacilityRecord, MinefieldRecord, RouteRecord } from '../types';
import { createDocxDocumentFromZip } from './docxTemplate';
import { formatDate, formatDateLongUk } from './format';
import { loadSignaturePng, type SignaturePng } from './signatures';

/** Розширений MinefieldRecord з усіма полями для шаблону. */
export interface MinefieldTemplateData {
  task_code: string;
  task_name_ukr: string;
  oblast_ukr: string;
  rayon_ukr: string;
  council_ukr: string;
  locality_ukr: string;
  imsma_hazard_code: string;
}

/** Дані закладу для шаблону (з атрибутів). */
export interface FacilityTemplateData {
  full_name_ukr: string;
  full_name_eng: string;
  type_of_hosp_ukr: string;
  type_of_hosp_eng: string;
  contact_ukr: string;
  contact_eng: string;
  address: string;
  address_eng: string;
  phone: string;
  locality: string;
  rayon: string;
  oblast: string;
  council: string;
  x: string;
  y: string;
  // Можливості закладу (departments)
  icu_ccu: string;
  surgical: string;
  orthopaedic: string;
  burn: string;
  neurological: string;
  cardiology: string;
  renal_urology: string;
  infection_disease: string;
  dental: string;
  braine_surgical: string;
  eye_injures_surgical: string;
  face_injures_surgical: string;
  // Обладнання (paraclinical)
  xray: string;
  computer_tomography: string;
  mri: string;
  ultrasound: string;
  laboratory: string;
  blood_products_available: string;
  oxygen: string;
  generator: string;
  military_medic_group: string;
  /** Дата оновлення статусу закладу (атрибут status_date). */
  status_date: string;
  /** Медик, який склав/перевірив картку (атрибут created_by_medic). */
  created_by_medic: string;
}

/** Повний набір даних для заповнення шаблону. */
export interface TemplateData extends MinefieldTemplateData, FacilityTemplateData {
  current_year: string;
  created_by_medic: string;
  /** Дата створення маршруту (атрибут created_date) у форматі ДД.ММ.РРРР. */
  created_date: string;
}

/**
 * Завантажити шаблон Word з Portal.
 * @param portalUrl - адреса Portal
 * @param itemId - ID елемента типу Document у Portal
 * @param token - токен доступу користувача
 */
export async function loadTemplate(
  portalUrl: string,
  itemId: string,
  token: string,
): Promise<ArrayBuffer> {
  const url = `${portalUrl}/sharing/rest/content/items/${itemId}/data`;
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) {
    throw new Error(`Не вдалося завантажити шаблон: ${response.status} ${response.statusText}`);
  }
  return response.arrayBuffer();
}

/**
 * Завантажити локальний шаблон (для демо-режиму або розробки).
 */
export async function loadLocalTemplate(path: string): Promise<ArrayBuffer> {
  const response = await fetch(path);
  if (!response.ok) {
    throw new Error(`Не вдалося завантажити шаблон: ${response.status} ${response.statusText}`);
  }
  return response.arrayBuffer();
}

/**
 * Витягти дані ділянки розмінування з атрибутів для шаблону.
 */
export function extractMinefieldData(
  minefield: MinefieldRecord,
  attributes: Record<string, unknown>,
): MinefieldTemplateData {
  const get = (key: string) => {
    const value = attributes[key];
    return value !== undefined && value !== null ? String(value).trim() : '';
  };

  return {
    task_code: get('task_code') || minefield.taskCode,
    task_name_ukr: get('task_name_ukr') || get('task_name') || minefield.name,
    oblast_ukr: get('oblast_ukr') || get('oblast'),
    rayon_ukr: get('rayon_ukr') || get('rayon'),
    council_ukr: get('council_ukr') || get('council'),
    locality_ukr: get('locality_ukr') || get('locality'),
    imsma_hazard_code: get('imsma_hazard_code') || get('hazard_code'),
  };
}

/**
 * Дата з атрибута закладу у форматі ДД.ММ.РРРР.
 *
 * ArcGIS віддає поля типу date як epoch-мілісекунди, демо-дані — як ISO
 * або вже готовий рядок ДД.ММ.РРРР. Порожнє значення лишаємо порожнім.
 */
function formatAttributeDate(value: unknown): string {
  if (value === undefined || value === null || value === '') return '';

  const fromDate = (date: Date): string =>
    Number.isNaN(date.getTime()) ? '' : formatDate(date.toISOString(), '');

  if (typeof value === 'number') {
    // Деякі сервіси віддають секунди, а не мілісекунди.
    return fromDate(new Date(value < 1e12 ? value * 1000 : value));
  }

  const text = String(value).trim();
  if (!text) return '';
  if (/^\d{10,14}$/.test(text)) {
    const numeric = Number(text);
    return fromDate(new Date(numeric < 1e12 ? numeric * 1000 : numeric));
  }
  return formatDate(text, '');
}

/**
 * Витягти дані закладу з атрибутів для шаблону.
 */
export function extractFacilityData(facility: FacilityRecord): FacilityTemplateData {
  const attrs = facility.attributes;

  const get = (key: string, fallback = '') => {
    const value = attrs[key];
    if (value === undefined || value === null) return fallback;
    const str = String(value).trim();
    return str || fallback;
  };

  // Перетворення yes/no на +/- для полів можливостей та обладнання
  const getYesNo = (key: string) => {
    const value = attrs[key];
    if (value === undefined || value === null) return '';
    const str = String(value).trim().toLowerCase();
    if (str === 'yes' || str === 'так' || str === 'true' || str === '1') return '+';
    if (str === 'no' || str === 'ні' || str === 'false' || str === '0') return '-';
    if (str === 'possible' || str === 'можливо') return '+/-';
    return str;
  };

  const location = facility.location || [0, 0];
  const phone = get('phone');
  const email = get('email');
  const contactFallback = [phone, email].filter(Boolean).join(', ');
  const contactUkr = get('contact_ukr', contactFallback);

  /**
   * У частині шарів (зокрема в демо-даних) немає окремих полів можливостей
   * та обладнання — там є лише текстові описи `departments`, `operations`,
   * `equipment`. Виводимо позначки «+»/«-» з цих описів, щоб контактний
   * лист не був порожнім. Якщо є явне поле (як у робочому шарі Portal),
   * воно має приоритет.
   */
  const splitSegments = (value: string) =>
    value
      .toLowerCase()
      .split(/[;,/]/)
      .map((segment) => segment.trim())
      .filter(Boolean);
  const clinicalSegments = splitSegments([get('departments'), get('operations')].join('; '));
  const equipmentSegments = splitSegments([get('equipment'), get('departments')].join('; '));
  const matches = (segments: string[], patterns: string[]) =>
    segments.some((segment) =>
      patterns.some((pattern) =>
        // Короткі абревіатури (КТ, МРТ) шукаємо як окремий елемент,
        // щоб не зловити випадковий збіг усередині іншого слова.
        pattern.length <= 3 ? segment === pattern || segment.startsWith(`${pattern} `) : segment.includes(pattern),
      ),
    );

  /** Явне yes/no-поле, інакше — висновок із текстового опису відділень. */
  const capability = (key: string, patterns: string[], extraKey?: string) => {
    const explicit = getYesNo(key) || (extraKey ? getYesNo(extraKey) : '');
    if (explicit) return explicit;
    if (clinicalSegments.length === 0) return '';
    return matches(clinicalSegments, patterns) ? '+' : '-';
  };

  /** Явне yes/no-поле, інакше — висновок із текстового опису обладнання. */
  const equipmentFlag = (key: string, patterns: string[], extraKey?: string) => {
    const explicit = getYesNo(key) || (extraKey ? getYesNo(extraKey) : '');
    if (explicit) return explicit;
    if (equipmentSegments.length === 0) return '';
    return matches(equipmentSegments, patterns) ? '+' : '-';
  };

  // «Хірургія» не повинна спрацьовувати на нейро-, щелепно-лицьову
  // чи офтальмологічну хірургію — для них є окремі рядки.
  const generalSurgery = (() => {
    const explicit = getYesNo('surgical');
    if (explicit) return explicit;
    if (clinicalSegments.length === 0) return '';
    const found = clinicalSegments.some(
      (segment) =>
        segment.includes('хірург') &&
        !segment.includes('нейро') &&
        !segment.includes('щелепно') &&
        !segment.includes('офтальм'),
    );
    return found ? '+' : '-';
  })();

  return {
    full_name_ukr: get('full_name_ukr', get('name_ukr', facility.name)),
    full_name_eng: get('full_name_eng', get('name_eng', facility.name)),
    type_of_hosp_ukr: get('type_of_hospital', facility.type),
    type_of_hosp_eng: get('type_of_hosp_eng', ''),
    contact_ukr: contactUkr,
    contact_eng: get('contact_eng', contactUkr),
    address: get('address', facility.address),
    address_eng: get('address_eng', ''),
    phone: get('phone', ''),
    locality: get('locality', ''),
    rayon: get('rayon', ''),
    oblast: get('oblast', get('region', '')),
    council: get('council', ''),
    x: location[0].toFixed(6),
    y: location[1].toFixed(6),
    // Можливості — явні поля або висновок із текстових описів
    icu_ccu: capability('icu_ccu', ['реанімац', 'інтенсивн'], 'has_icu'),
    surgical: generalSurgery,
    orthopaedic: capability('orthopaedic', ['ортопед', 'травматолог']),
    burn: capability('burn', ['опік', 'опіков']),
    neurological: capability('neurological', ['невролог']),
    cardiology: capability('cardiology', ['кардіолог']),
    renal_urology: capability('renal_urology', ['нефролог', 'уролог']),
    infection_disease: capability('infection_disease', ['інфекційн']),
    dental: capability('dental', ['стоматолог']),
    braine_surgical: capability('braine_surgical', ['нейрохірург', 'нейро']),
    eye_injures_surgical: capability('eye_injures_surgical', ['офтальм']),
    face_injures_surgical: capability('face_injures_surgical', ['щелепно']),
    // Обладнання — явні поля або висновок із текстових описів
    xray: equipmentFlag('xray', ['рентген'], 'has_xray'),
    computer_tomography: equipmentFlag('computer_tomography', ['комп', 'томограф', 'кт'], 'has_ct'),
    mri: equipmentFlag('mri', ['мрт', 'магнітно'], 'has_mri'),
    ultrasound: equipmentFlag('ultrasound', ['узд', 'ультразвук']),
    laboratory: equipmentFlag('laboratory', ['лаборатор']),
    blood_products_available: equipmentFlag('blood_products_available', ['кров']),
    oxygen: equipmentFlag('oxygen', ['кисень', 'кисн']),
    generator: equipmentFlag('generator', ['генератор']),
    // Медична група також перетворюється
    military_medic_group: getYesNo('military_medic_group'),
    // Дата статусу та підпис медика — з атрибутів самого закладу.
    status_date: formatAttributeDate(attrs['status_date']),
    created_by_medic: get('created_by_medic'),
  };
}

/**
 * Підготувати повний набір даних для шаблону.
 */
export function prepareTemplateData(
  route: RouteRecord,
  minefield: MinefieldRecord,
  minefieldAttributes: Record<string, unknown>,
  facility: FacilityRecord,
): TemplateData {
  const minefieldData = extractMinefieldData(minefield, minefieldAttributes);
  const facilityData = extractFacilityData(facility);

  return {
    ...minefieldData,
    ...facilityData,
    current_year: new Date().getFullYear().toString(),
    created_by_medic: route.surveyedBy || '',
    // Дата створення маршруту — з атрибута created_date (у createdAt він
    // потрапляє під час читання шару; див. ROUTE_CANDIDATES.createdAt).
    // Формат — «14 жовтня 2026».
    created_date: formatDateLongUk(route.createdAt),
    // military_medic_group вже є в facilityData, просто перевизначаємо для ясності
    military_medic_group: facilityData.military_medic_group,
  };
}

/**
 * Вставити PNG-підпис у текстову фігуру-підпис (`wps:wsp` з єдиним текстом
 * `sign`, у шаблонах — фігура «Поле 1») або замість плейсхолдера `{sign}`
 * (старі шаблони). Текст `sign` у VML-fallback тієї ж фігури прибирається
 * завжди (актуальний вміст малює гілка Choice).
 *
 * Механіка OOXML: PNG кладеться в `word/media/`, зв'язок — у
 * `word/_rels/document.xml.rels`, а вміст фігури замінюється інлайн-картинкою,
 * вписаною в рамку фігури (мінус внутрішні поля, пропорції збережено).
 * Неймспейс `pic` додається до кореня за потреби.
 * Без підпису (null) текст `sign` прибирається — лишається порожня фігура.
 * Якщо ні фігури, ні тега в шаблоні немає — нічого не робить (false).
 */
const SIGN_TAG_RE =
  /<w:r\b[^>]*>(?:(?!<\/w:r>)[\s\S])*?<w:t>\{\s*sign\s*\}<\/w:t>(?:(?!<\/w:r>)[\s\S])*?<\/w:r>/g;
const SHAPE_BLOCK_RE = /<wps:wsp>[\s\S]*?<\/wps:wsp>/g;
const TXBX_CONTENT_RE = /<w:txbxContent>[\s\S]*?<\/w:txbxContent>/;
const FALLBACK_TXBX_RE = /(<v:textbox>\s*<w:txbxContent>)[\s\S]*?(<\/w:txbxContent>\s*<\/v:textbox>)/g;
const TEXT_RUN_RE = /<w:t[^>]*>([^<]*)<\/w:t>/g;
const PIC_NAMESPACE = 'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"';
/** 1 мм в EMU. */
const EMU_PER_MM = 36000;
/** Максимальні габарити підпису в документі для вбудованого `{sign}`, мм. */
const SIGN_MAX_W_MM = 34;
const SIGN_MAX_H_MM = 8;
/** Внутрішні поля фігури за замовчуванням (EMU), якщо bodyPr їх не задає. */
const DEFAULT_INSETS_EMU = { l: 91440, t: 45720, r: 91440, b: 45720 };

function drawingRun(relId: string, docPrId: number, widthEmu: number, heightEmu: number): string {
  return (
    `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0">` +
    `<wp:extent cx="${widthEmu}" cy="${heightEmu}"/>` +
    `<wp:docPr id="${docPrId}" name="Підпис"/>` +
    `<wp:cNvGraphicFramePr/>` +
    `<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
    `<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
    `<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
    `<pic:nvPicPr><pic:cNvPr id="${docPrId}" name="Підпис"/><pic:cNvPicPr/></pic:nvPicPr>` +
    `<pic:blipFill><a:blip r:embed="${relId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
    `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${widthEmu}" cy="${heightEmu}"/>` +
    `</a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>` +
    `</pic:pic></a:graphicData></a:graphic>` +
    `</wp:inline></w:drawing></w:r>`
  );
}

export function injectSignatureImage(zip: PizZip, signature: SignaturePng | null): boolean {
  const documentFile = zip.file('word/document.xml');
  const relsFile = zip.file('word/_rels/document.xml.rels');
  const contentTypesFile = zip.file('[Content_Types].xml');
  if (!documentFile || !relsFile || !contentTypesFile) return false;

  let xml = documentFile.asText();
  let found = false;
  let mediaIndex = 0;
  let relsOut: string | null = null;

  const rels = relsFile.asText();
  const usedIds = [...rels.matchAll(/Id="rId(\d+)"/g)].map((m) => Number(m[1]));
  let nextRelId = usedIds.length > 0 ? Math.max(...usedIds) + 1 : 1;

  // Додає PNG у пакет і повертає дані для drawing (relId + розміри в EMU).
  const addImage = (drawW: number, drawH: number): { relId: string; docPrId: number; widthEmu: number; heightEmu: number } => {
    if (!signature) throw new Error('addImage без підпису');
    const relId = `rId${nextRelId + mediaIndex}`;
    const target = `media/sign${mediaIndex}.png`;
    zip.file(`word/${target}`, signature.bytes);
    relsOut = (relsOut ?? rels).replace(
      '</Relationships>',
      `<Relationship Id="${relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="${target}"/></Relationships>`,
    );
    const result = {
      relId,
      docPrId: 1000 + mediaIndex,
      widthEmu: Math.round(drawW * EMU_PER_MM),
      heightEmu: Math.round(drawH * EMU_PER_MM),
    };
    mediaIndex += 1;
    return result;
  };

  const fitInto = (maxW: number, maxH: number): { drawW: number; drawH: number } | null => {
    if (!signature || maxW <= 0 || maxH <= 0) return null;
    const aspect = signature.width / Math.max(1, signature.height);
    const drawH = Math.min(maxH, maxW / aspect);
    return { drawW: drawH * aspect, drawH };
  };

  // 1) Текстові фігури wps:wsp, весь текст яких — `sign` (може бути
  // розбитий на кілька ранів, як «s»+«ign» у CDS-шаблоні).
  xml = xml.replace(SHAPE_BLOCK_RE, (block) => {
    const txbx = block.match(TXBX_CONTENT_RE);
    if (!txbx) return block;
    const texts = [...txbx[0].matchAll(TEXT_RUN_RE)].map((m) => m[1]);
    if (texts.join('').trim() !== 'sign') return block;
    found = true;
    if (!signature) {
      return block.replace(txbx[0], '<w:txbxContent><w:p><w:r><w:t></w:t></w:r></w:p></w:txbxContent>');
    }
    const ext = block.match(/<a:ext cx="(\d+)" cy="(\d+)"\/>/);
    if (!ext) return block;
    const bodyPr = block.match(/<wps:bodyPr[^>]*>/)?.[0] ?? '';
    const inset = (name: 'lIns' | 'tIns' | 'rIns' | 'bIns', fallback: number): number => {
      const m = bodyPr.match(new RegExp(`${name}="(\\d+)"`));
      return m ? Number(m[1]) : fallback;
    };
    const maxW = (Number(ext[1]) - inset('lIns', DEFAULT_INSETS_EMU.l) - inset('rIns', DEFAULT_INSETS_EMU.r)) / EMU_PER_MM;
    const maxH = (Number(ext[2]) - inset('tIns', DEFAULT_INSETS_EMU.t) - inset('bIns', DEFAULT_INSETS_EMU.b)) / EMU_PER_MM;
    const fit = fitInto(maxW, maxH);
    if (!fit) return block;
    const img = addImage(fit.drawW, fit.drawH);
    return block.replace(
      txbx[0],
      () => `<w:txbxContent><w:p>${drawingRun(img.relId, img.docPrId, img.widthEmu, img.heightEmu)}</w:p></w:txbxContent>`,
    );
  });

  // 2) Legacy: вбудований ран `{sign}` (старі шаблони).
  if (signature) {
    xml = xml.replace(SIGN_TAG_RE, () => {
      found = true;
      const aspect = signature.width / Math.max(1, signature.height);
      const drawH = Math.min(SIGN_MAX_H_MM, SIGN_MAX_W_MM / aspect);
      const img = addImage(drawH * aspect, drawH);
      return drawingRun(img.relId, img.docPrId, img.widthEmu, img.heightEmu);
    });
  }

  // 3) VML-fallback тієї ж фігури (mc:Fallback для Word ≤2007): текст `sign`
  // завжди прибираємо — актуальний вміст малює гілка Choice.
  xml = xml.replace(FALLBACK_TXBX_RE, (m, open, close) => {
    const texts = [...m.matchAll(TEXT_RUN_RE)].map((t) => t[1]);
    if (texts.join('').trim() !== 'sign') return m;
    found = true;
    return `${open}<w:p><w:r><w:t></w:t></w:r></w:p>${close}`;
  });

  if (!found) return false;

  // Неймспейс pic є не в усіх шаблонах — додаємо до кореня за потреби.
  if (!xml.includes('xmlns:pic')) {
    xml = xml.replace('<w:document', `<w:document ${PIC_NAMESPACE}`);
  }

  const contentTypes = contentTypesFile.asText();
  if (!contentTypes.includes('Extension="png"')) {
    zip.file(
      '[Content_Types].xml',
      contentTypes.replace('</Types>', '<Default Extension="png" ContentType="image/png"/></Types>'),
    );
  }

  if (relsOut !== null) zip.file('word/_rels/document.xml.rels', relsOut);
  zip.file('word/document.xml', xml);
  return true;
}

/**
 * Згенерувати документ Word за шаблоном та завантажити його.
 *
 * @param templateBuffer - ArrayBuffer шаблону .docx
 * @param data - дані для заповнення плейсхолдерів
 * @param filename - ім'я файлу для завантаження
 * @param options.signature - PNG-підпис: вставляється у фігуру `sign`
 * (або замість `{sign}`); без нього текст `sign` прибирається, лишається
 * порожня фігура
 */
export function generateDocument(
  templateBuffer: ArrayBuffer,
  data: TemplateData,
  filename: string,
  options: { signature?: SignaturePng | null } = {},
): void {
  try {
    const zip = new PizZip(templateBuffer);
    injectSignatureImage(zip, options.signature ?? null);
    const doc = createDocxDocumentFromZip(zip);

    doc.render(data);

    const blob = doc.getZip().generate({
      type: 'blob',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    });

    saveAs(blob, filename);
  } catch (error) {
    console.error('Помилка генерації документу:', error);
    throw new Error(`Не вдалося згенерувати документ: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Очищує частину імені файлу: службові символи (заборонені у Windows)
 * замінюються на '_', зайві пробіли стискаються, кінцеві крапки/пробіли
 * прибираються (Windows їх обрізає сам).
 */
function sanitizeFileNamePart(value: string): string {
  return value
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
}

/**
 * Повний цикл експорту: завантажити шаблон, заповнити і завантажити документ.
 */
export async function exportResponsePlan(
  route: RouteRecord,
  minefield: MinefieldRecord,
  minefieldAttributes: Record<string, unknown>,
  facility: FacilityRecord,
  options: {
    templatePath?: string;
    portalUrl?: string;
    templateItemId?: string;
    token?: string;
  } = {},
): Promise<void> {
  // Завантажити шаблон
  let templateBuffer: ArrayBuffer;
  if (options.templatePath) {
    templateBuffer = await loadLocalTemplate(options.templatePath);
  } else if (options.portalUrl && options.templateItemId && options.token) {
    templateBuffer = await loadTemplate(options.portalUrl, options.templateItemId, options.token);
  } else {
    throw new Error('Потрібно вказати templatePath або portalUrl + templateItemId + token');
  }

  // Підготувати дані
  const data = prepareTemplateData(route, minefield, minefieldAttributes, facility);

  // Підпис медика (created_by_medic == surveyedBy маршруту): PNG з прозорим
  // фоном; null — тег {sign} лишається порожнім, як раніше.
  const signature = await loadSignaturePng(data.created_by_medic);

  // Ім'я файлу: ПР-{task_name}-{task_code}.docx
  const filename = `ПР-${[route.taskName, route.code].map(sanitizeFileNamePart).filter(Boolean).join('-') || 'route'}.docx`;

  // Згенерувати і завантажити
  generateDocument(templateBuffer, data, filename, { signature });
}
