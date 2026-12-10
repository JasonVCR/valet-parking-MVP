import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "AeroValet | Reserva de Aparcamiento en Aeropuertos",
  description:
    "Marketplace de reserva de plazas y servicio valet en aeropuertos. Tarifas calculadas en servidor con verificación de capacidad.",
  icons: {
    icon: "/favicon.ico",
    apple: "/icons/icon-192.png",
  },
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="es" suppressHydrationWarning>
      <body suppressHydrationWarning>{children}</body>
    </html>
  );
}
