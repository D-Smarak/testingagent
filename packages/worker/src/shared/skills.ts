import fs from 'node:fs';
import path from 'node:path';
import {root} from '../config.ts';

/** Project-owned stack micro-skills (skills/*.md) selected by Spec Sheet stackTags. Trusted guidance, not evidence. */
export type Skill = {name: string; tags: string[]; summary: string; text: string; surfaces?: string[]};

export function loadSkills(dir = path.join(root, 'skills')): Skill[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(f => /^[a-z0-9-]+\.md$/.test(f)).sort().flatMap(f => {
    const raw = fs.readFileSync(path.join(dir, f), 'utf8');
    const m = raw.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
    if (!m) return [];
    const field = (k: string) => m[1].match(new RegExp(`^${k}:\\s*(.+)$`, 'm'))?.[1].trim() ?? '';
    const list = (k: string) => field(k).replace(/^\[|\]$/g, '').split(',').map(t => t.trim()).filter(Boolean);
    const surfaces = list('surfaces');
    return [{name: field('name') || f.slice(0, -3), tags: list('tags'), summary: field('summary'), text: m[2].trim().slice(0, 6000), ...(surfaces.length ? {surfaces} : {})}];
  });
}

/**
 * Skills matching the Spec Sheet stack tags. M7: with an incident `surface`, a skill that declares `surfaces` is kept
 * only for those surfaces (skills without `surfaces` stay global), so diagnosis no longer sends every stack skill.
 */
export function skillsFor(stackTags: string[] = [], all = loadSkills(), surface?: string) {
  const wanted = new Set(stackTags);
  return all.filter(s => s.tags.some(t => wanted.has(t)) && (!surface || !s.surfaces?.length || s.surfaces.includes(surface)));
}
