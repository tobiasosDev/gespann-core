/** Common device sizes in CSS pixels, smallest first. */
export const VIEWPORTS = [
    { id: "phone-s", name: "Small phone", width: 375, height: 667 },
    { id: "phone-l", name: "Large phone", width: 430, height: 932 },
    { id: "tablet", name: "Tablet", width: 768, height: 1024 },
    { id: "laptop", name: "Laptop", width: 1280, height: 800 },
    { id: "desktop", name: "Desktop", width: 1440, height: 900 },
    { id: "desktop-l", name: "Large desktop", width: 1920, height: 1080 },
];
/** The project's stored list (`phone-s,desktop`), as known sizes in preset order; unknown ids drop out. */
export function viewportsOf(stored) {
    const ids = new Set((stored ?? "").split(",").map((s) => s.trim()));
    return VIEWPORTS.filter((v) => ids.has(v.id));
}
