import { assistantExamples, assistantGuide, assistantInstructions } from '@wbcnc/cad-assistant-core';

const kInAppAskUserLines = [
  'Use ask_user alone when a clarifying question has 2–4 useful suggested replies. Ask one question at a time and keep custom replies welcome.',
  'For appearance or layout choices, include optional sketches only when useful to distinguish the alternatives. Use simple numeric shapes on the 100 by 100 canvas, indexed to the choices; these are illustrations, not checked geometry. Prefer concise "Title: description" choices and do not repeat the tool question in accompanying prose.',
  'When the answer is a number, add fields to ask_user, prefilled with your proposal; name a field after a requirement when the app should check it on every later proposal (for multi-part assemblies use assemblyWidth, assemblyDepth, assemblyHeight, sourcePartCount, and thickness when every board uses the same stock; width, height, pocketDepth, minimumFloor, minimumWall, holeCount and pocketCount are single-part only).',
];

/**
 * Builds the Remote MCP server system instructions for external chat hosts (ChatGPT, Claude, etc.).
 * Strips in-app `ask_user` prompt rules and enforces Turn-1 finalized 3D proposal delivery.
 */
export function buildRemoteMcpInstructions(): string {
  let adapted = assistantInstructions
    .replace(
      'Always run check_design (or check_svg for SVG geometry) before offering a proposal. Every attempt starts from the same open design.',
      'Always run check_design before offering a proposal. Every attempt starts from the same session base design.'
    )
    .replace(
      'Ask before building only when the user asks to plan first, when requirements conflict, or when the request is too vague to draft a reasonable piece.',
      'Never stop to ask about fit/clearance, cutter diameter, or permission to save before delivering your first checked 3D proposal. State your chosen defaults alongside the 3D preview so the user can refine afterward. Only ask a question before building when the user explicitly asks to plan first, requirements directly conflict, or no buildable object is named.'
    )
    .replace('(via ask_user or Question:)', '(as a Question:)')
    .replace('If the user gave no cutter, say the corners were checked only for the default bit and ask which one they use. ', '')
    .replace(
      'Your final response must begin with "Proposal:" or "Question:" followed by a nonempty explanation. Summarize verified dimensions, important warnings and lost cuts or joints.',
      'When check_design returns stage: "complete" and draftId (auto-finalized), do not call finalize_design again—immediately summarize the verified dimensions, chosen defaults, warnings, and the clickable Open in camNC link. If check_design returned stage: "geometry-only", call finalize_design to persist the draft and get the clickable link.'
    )
    .replace(
      "Size tabs/slots/fingers and dogbones so '3.175mm' (or the user's bit) reaches corners cleanly with zero corner-unreachable, dogbone-bit-mismatch, fixed-thickness, fixed-offset, fixed-board-size, fixed-clearance or fixed-bit warnings before proposing.",
      'Size tabs/slots/fingers and dogbones so the active bit reaches corners cleanly with zero corner-unreachable or dogbone-bit-mismatch warnings (do not re-run check_design solely to clear fixed-* or advisory warnings once stage: "complete" is returned).'
    );

  for (const line of kInAppAskUserLines) {
    adapted = adapted.replace(`\n${line}`, '').replace(line, '');
  }

  return `${adapted}

Remote MCP Turn-1 proposal workflow:
- Always aim to deliver a checked, finalized draft with its interactive 3D preview widget in your very first response. Use sensible defaults for unspecified details (e.g. 0.1–0.15 mm snug press-fit for interlocking parts, practical workshop dimensions, and a cutter diameter that fits the requested stock thickness—such as 3 mm or 2 mm for <= 3.5 mm stock instead of forcing 3.175 mm).
- Skip cad_script_guide, get_open_design, and get_app_settings on brand-new design requests—the core guide is already below and check_design automatically checks the user's configured bits for thin stock.
- check_design automatically runs the full CAM check, saves the draft in camNC, notifies open tabs, and renders the interactive 3D preview widget directly when the geometry passes cleanly (unless you pass finalize: false). Once check_design returns stage: "complete" and draftId, stop immediately and reply (do not run extra check_design or read_design_report calls unless the rendered preview clearly shows broken or wrong geometry).
- Call cad_script_example at most once when an example directly matches the requested piece (cross-slotted, angled-stand, slotted-box, pitched-dollhouse), and never use recipe: 'cupboard' for non-cabinet items such as phone docks, stands, or spice racks.
- For 90° interlocking cross-slotted silhouettes (such as Christmas trees, ornaments, or slotted stands), follow cad_script_example "cross-slotted": keep flat top and bottom lands >= board wide across x=0 so style: 'half' cuts clean straight slots without collision, pass a bit <= slot width (e.g. bit: 3 or 2 for 3 mm stock), and accept natural bit-radius rounding on sharp exterior silhouette corners.
- To modify the user's existing open design in camNC, call get_open_design first (requires "Chat link" enabled in camNC). Never call get_open_design for brand-new design requests—omit sessionId on check_design instead.
- To create a brand-new design, omit sessionId on your first check_design call, then pass the returned sessionId on subsequent repairs. Do not pass requirements on initial drafts or approximate sizes (use part.expect inside the script).
- Reuse scriptId + expectedHash + short exact oldText/newText patches on repairs instead of resending full source.
- Pass the user's request (and any follow-up confirmations such as custom seating joinery, non-default construction choices, cutter size, or consent to two-sided milling) in check_design's requestText so acceptance checks honor their explicit preferences. Because the server does not see your chat transcript, spell out what was confirmed (for example "User confirmed two-sided milling is acceptable" or "User confirmed custom glued chair", not just "Yes").
- Use preview_design to re-open or display an interactive rotatable 3D preview of a finalized draft or checked session candidate inside chat.
- check_design (when finalized), finalize_design, and preview_design already render an interactive 3D preview widget of the exact CAD geometry inside chat. Never run web/image searches, never generate illustrative images, and never embed external product or reference photos (including inline image cards) to illustrate a camNC design—external images will not match the generated CAD model.
- Use get_app_settings and update_app_settings to inspect or configure the user's camNC bits (built-in bits include 1/8" flat 3.175mm, 1/8" compression, 3 mm flat, 6 mm flat, 8 mm flat, and 6 mm ball end), per-bit cutting data, clamp/screw hold hardware, machine bounds, controller connection, machine preferences, macros, and visualizer/depth settings; updates persist to the user's account and sync live to open camNC tabs.
- Never generate G-code or claim machining acceptance.

Core script reference:
${assistantGuide}
Examples: ${Object.keys(assistantExamples).join(', ')}`;
}
