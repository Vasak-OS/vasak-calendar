//! Lo que llega cuando se abre el calendario con un `.ics` por argumento.
//!
//! Declararse manejador de `text/calendar` —`MimeType` en la entrada del menú y
//! `%u` en el `Exec`— es prometer que, al abrir un `.ics` desde el gestor de
//! archivos o desde un adjunto, esta ventana muestra un alta con lo que el
//! archivo decía. Quien lanza el programa le pasa la ruta como argumento, y esto
//! es lo que la entiende.
//!
//! La segunda invocación —la aplicación ya abierta— la atiende la clausura del
//! plugin `single-instance` (ver `lib.rs`): corre **dentro del proceso vivo**,
//! trae la ventana al frente con [`crate::instancia_unica`] y, si venía un
//! `.ics`, emite [`EVENTO`]. El arranque en frío no puede emitir —cuando el
//! programa lee sus argumentos el WebView todavía no existe, así que el evento
//! iría a nadie—, así que guarda el suyo en [`AperturaPendiente`] y la ventana
//! lo viene a buscar cuando está lista. Es el mismo patrón que el `mailto:` de
//! vasak-mail.
//!
//! **No se guarda el evento solo.** Lo que se abre es un alta para que la persona
//! lo revise y elija el calendario: el archivo lo escribió cualquiera y el alta
//! conservadora la decide quien usa el sistema (decisión 3). El parseo de
//! iCalendar se reutiliza de [`crate::caldav`]; acá sólo se arma el borrador que
//! el frontend trata como un `CalendarEvent`.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Runtime};

use crate::caldav;

/// El evento con el que se le avisa a la ventana que abra un alta.
pub const EVENTO: &str = "abrir-ics";

/// Un alta pedida desde afuera, con un `.ics`.
///
/// Los nombres van en snake_case y tal cual al frontend, que los trata como un
/// `CalendarEvent`: cambiar uno acá es cambiarlo del otro lado.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Default)]
pub struct EventoImportado {
    pub uid: String,
    pub title: String,
    /// El comienzo en ISO 8601 UTC. Vacío si no había uno legible.
    pub start: String,
    /// El fin en ISO 8601 UTC. Vacío si no traía `DTEND`: la duración **no** se
    /// interpreta, que un fin inventado mostraría una barra que no corresponde.
    pub end: String,
    pub all_day: bool,
    pub location: String,
    pub description: String,
    /// La zona en la que lo escribieron, tal como venía en el archivo.
    pub zone: String,
}

/// Resuelve un argumento a la ruta de un archivo, si es una ruta y no una opción.
///
/// El gestor de archivos pasa un `file://` codificado por ciento; una terminal
/// pasa la ruta pelada y sin codificar. El mismo criterio que vasak-resonance.
pub fn ruta_desde_argumento(arg: &str, base: &Path) -> Option<PathBuf> {
    // Una opción (`--no-sandbox` del motor en dev, entre otras) no es una ruta.
    if arg.starts_with('-') {
        return None;
    }

    if let Some(resto) = arg.strip_prefix("file://") {
        // `file://localhost/x` y `file:///x` dan los dos `/x`.
        let resto = resto.strip_prefix("localhost").unwrap_or(resto);
        // El gestor codifica los espacios como `%20`: acá sí se decodifica.
        return Some(PathBuf::from(decodificar(resto)));
    }

    // Una ruta pelada no se decodifica: en una terminal `%20` es literal.
    let ruta = PathBuf::from(arg);
    if ruta.is_absolute() {
        Some(ruta)
    } else {
        Some(base.join(arg))
    }
}

/// El primer argumento que resuelve a un `.ics` que existe, si hay alguno.
///
/// El primero y no el último: un lanzador que pase dos es un lanzador roto, y
/// abrir dos altas por un clic sería peor que atender una sola.
pub fn primer_ics<I, S>(argumentos: I, base: &Path) -> Option<PathBuf>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    argumentos
        .into_iter()
        .filter_map(|arg| ruta_desde_argumento(arg.as_ref(), base))
        .find(|ruta| es_ics(ruta))
}

/// Si una ruta es un `.ics` que existe como archivo.
///
/// La extensión sin distinguir mayúsculas (`.ICS` cuenta) y que de verdad esté:
/// una ruta que no existe no se puede abrir.
fn es_ics(ruta: &Path) -> bool {
    ruta.extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("ics"))
        && ruta.is_file()
}

/// Arma el alta a partir del texto de un `.ics`, con su primer componente.
///
/// El primero: un archivo de invitación trae un evento, y si trae más el que
/// importa es el primero. Sin comienzo legible no hay alta —no habría dónde
/// ubicarla—; sin `DTEND` el fin queda vacío, que la duración no se interpreta.
pub fn evento_de_ics(ical: &str) -> Option<EventoImportado> {
    let componente = caldav::components_of(ical).into_iter().next()?;

    let inicio = componente.start.as_ref()?;
    let start = inicio.to_utc()?;
    let end = componente
        .end
        .as_ref()
        .and_then(|m| m.to_utc())
        .map(|fin| fin.to_rfc3339())
        .unwrap_or_default();
    let all_day = inicio.is_date();
    let (location, description) = texto_extra(ical);

    Some(EventoImportado {
        uid: componente.uid,
        title: componente.title,
        start: start.to_rfc3339(),
        end,
        all_day,
        location,
        description,
        zone: componente.zone_name,
    })
}

/// La `LOCATION` y la `DESCRIPTION` del primer `VEVENT`, que `components_of` no
/// guarda.
///
/// Sólo del primer evento y sólo de su nivel: un `VALARM` adentro trae su propia
/// `DESCRIPTION` —la del aviso, no la de la reunión— y no hay que tomarla. Se
/// cuenta la anidación igual que [`crate::caldav::components_of`] para saltear
/// entero lo que abre otro componente.
fn texto_extra(ical: &str) -> (String, String) {
    let mut location: Option<String> = None;
    let mut description: Option<String> = None;
    // `true` una vez abierto el primer `VEVENT`.
    let mut dentro = false;
    // Cuántos componentes hay abiertos **dentro** del evento.
    let mut anidado = 0usize;

    for linea in caldav::unir_lineas(ical) {
        let Some((nombre, _parametros, valor)) = caldav::partir_linea(&linea) else {
            continue;
        };

        match (nombre.as_str(), valor.trim()) {
            ("BEGIN", "VEVENT") => {
                dentro = true;
                anidado = 0;
                continue;
            }
            // El `END:VEVENT` del primero cierra la lectura: lo que venga después
            // es de otro evento.
            ("END", "VEVENT") if dentro => break,
            // Cualquier otro componente abierto acá adentro se cuenta para
            // saltearlo entero, sin mirar qué trae.
            ("BEGIN", _) if dentro => {
                anidado += 1;
                continue;
            }
            ("END", _) if dentro => {
                anidado = anidado.saturating_sub(1);
                continue;
            }
            _ => {}
        }

        if dentro && anidado == 0 {
            match nombre.as_str() {
                "LOCATION" if location.is_none() => location = Some(caldav::texto_de(&valor)),
                "DESCRIPTION" if description.is_none() => {
                    description = Some(caldav::texto_de(&valor))
                }
                _ => {}
            }
        }
    }

    (
        location.unwrap_or_default(),
        description.unwrap_or_default(),
    )
}

/// El `.ics` del arranque, hasta que el frontend lo venga a buscar.
///
/// Un `Mutex` envenenado no tira la aplicación: si el lock falla, no hay evento
/// pendiente y se sigue como si no se hubiera abierto ninguno.
#[derive(Default)]
pub struct AperturaPendiente(Mutex<Option<EventoImportado>>);

impl AperturaPendiente {
    fn guardar(&self, evento: EventoImportado) {
        if let Ok(mut guardado) = self.0.lock() {
            *guardado = Some(evento);
        }
    }

    fn tomar(&self) -> Option<EventoImportado> {
        self.0.lock().ok().and_then(|mut guardado| guardado.take())
    }
}

/// Guarda el `.ics` con el que se abrió la aplicación, si hubo uno.
pub fn guardar_el_del_arranque<R: Runtime>(app: &AppHandle<R>) {
    let base = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/"));
    if let Some(evento) = primer_ics(std::env::args().skip(1), &base).and_then(|ruta| leer(&ruta)) {
        app.state::<AperturaPendiente>().guardar(evento);
    }
}

/// Atiende el `.ics` de una segunda invocación.
///
/// Acá se emite y no se guarda: la ventana ya existe y está escuchando, igual
/// que `mailto::atender` de vasak-mail. Así un clic no abre dos altas.
pub fn atender<R: Runtime>(app: &AppHandle<R>, argv: &[String], cwd: &Path) {
    let Some(evento) =
        primer_ics(argv.iter().skip(1).map(|s| s.as_str()), cwd).and_then(|ruta| leer(&ruta))
    else {
        return;
    };

    if let Err(error) = app.emit(EVENTO, evento) {
        eprintln!("[apertura] no se pudo avisar a la ventana del .ics: {error}");
    }
}

/// Lee un `.ics` del disco y arma el alta, si se puede.
fn leer(ruta: &Path) -> Option<EventoImportado> {
    let contenido = std::fs::read_to_string(ruta).ok()?;
    evento_de_ics(&contenido)
}

/// El `.ics` pendiente del arranque, que la ventana viene a buscar cuando está
/// lista. Lo devuelve una sola vez.
#[tauri::command]
pub fn tomar_ics_pendiente(app: tauri::AppHandle) -> Option<EventoImportado> {
    app.state::<AperturaPendiente>().tomar()
}

/// Deshace la codificación por ciento de la parte de ruta de un `file://`.
///
/// Lo que no es una secuencia válida se deja tal cual en vez de descartarse: un
/// `%` suelto no puede ser motivo de perder la ruta entera. Y lo que se
/// decodifica se junta como bytes y recién ahí se lee como UTF-8, porque un
/// carácter acentuado son dos secuencias `%XX` y leerlas de a una daría dos
/// mitades que no son nada.
fn decodificar(texto: &str) -> String {
    let bytes = texto.as_bytes();
    let mut salida: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;

    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let alto = (bytes[i + 1] as char).to_digit(16);
            let bajo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(alto), Some(bajo)) = (alto, bajo) {
                salida.push((alto * 16 + bajo) as u8);
                i += 3;
                continue;
            }
        }
        salida.push(bytes[i]);
        i += 1;
    }

    String::from_utf8_lossy(&salida).into_owned()
}

#[cfg(test)]
mod tests {
    //! Lo que se prueba es lo que alguien nota: que un clic en un `.ics` abra el
    //! alta con lo que el archivo decía. El núcleo es puro; sólo `primer_ics`
    //! toca el disco, y ahí se usan archivos reales en un directorio temporal.

    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// Un directorio temporal propio de cada prueba, que se borra al soltarlo.
    struct Temporal(PathBuf);

    impl Temporal {
        fn nuevo() -> Self {
            static CONTADOR: AtomicUsize = AtomicUsize::new(0);
            let n = CONTADOR.fetch_add(1, Ordering::SeqCst);
            let ruta = std::env::temp_dir().join(format!(
                "vasak-calendar-apertura-{}-{n}",
                std::process::id()
            ));
            std::fs::create_dir_all(&ruta).unwrap();
            Temporal(ruta)
        }

        fn archivo(&self, nombre: &str) -> PathBuf {
            let ruta = self.0.join(nombre);
            std::fs::write(&ruta, "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n").unwrap();
            ruta
        }
    }

    impl Drop for Temporal {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn base() -> PathBuf {
        PathBuf::from("/base")
    }

    // ---- ruta_desde_argumento ----

    #[test]
    fn una_opcion_no_es_una_ruta() {
        assert_eq!(ruta_desde_argumento("--no-sandbox", &base()), None);
        assert_eq!(ruta_desde_argumento("-x", &base()), None);
    }

    #[test]
    fn una_ruta_absoluta_queda_como_viene() {
        assert_eq!(
            ruta_desde_argumento("/tmp/a.ics", &base()),
            Some(PathBuf::from("/tmp/a.ics"))
        );
    }

    #[test]
    fn una_ruta_relativa_se_resuelve_contra_la_base() {
        assert_eq!(
            ruta_desde_argumento("a.ics", &base()),
            Some(PathBuf::from("/base/a.ics"))
        );
    }

    #[test]
    fn un_file_url_pierde_el_esquema() {
        assert_eq!(
            ruta_desde_argumento("file:///tmp/a.ics", &base()),
            Some(PathBuf::from("/tmp/a.ics"))
        );
    }

    #[test]
    fn un_file_url_con_localhost_da_la_misma_ruta() {
        assert_eq!(
            ruta_desde_argumento("file://localhost/tmp/a.ics", &base()),
            Some(PathBuf::from("/tmp/a.ics"))
        );
    }

    #[test]
    fn un_file_url_se_decodifica_por_ciento() {
        assert_eq!(
            ruta_desde_argumento("file:///tmp/con%20espacio.ics", &base()),
            Some(PathBuf::from("/tmp/con espacio.ics"))
        );
    }

    #[test]
    fn una_ruta_pelada_no_se_decodifica() {
        assert_eq!(
            ruta_desde_argumento("/tmp/con%20espacio.ics", &base()),
            Some(PathBuf::from("/tmp/con%20espacio.ics"))
        );
        assert_eq!(
            ruta_desde_argumento("con%20espacio.ics", &base()),
            Some(PathBuf::from("/base/con%20espacio.ics"))
        );
    }

    #[test]
    fn la_decodificacion_junta_los_bytes_de_un_caracter_acentuado() {
        assert_eq!(
            ruta_desde_argumento("file:///tmp/sesi%C3%B3n.ics", &base()),
            Some(PathBuf::from("/tmp/sesión.ics"))
        );
    }

    #[test]
    fn un_porcentaje_suelto_o_invalido_se_deja_tal_cual() {
        assert_eq!(
            ruta_desde_argumento("file:///tmp/100%.ics", &base()),
            Some(PathBuf::from("/tmp/100%.ics"))
        );
        assert_eq!(
            ruta_desde_argumento("file:///tmp/a%zzb.ics", &base()),
            Some(PathBuf::from("/tmp/a%zzb.ics"))
        );
        // Un `%` con un solo dígito al final tampoco se pierde.
        assert_eq!(
            ruta_desde_argumento("file:///tmp/a%2", &base()),
            Some(PathBuf::from("/tmp/a%2"))
        );
    }

    #[test]
    fn la_secuencia_de_ciento_al_final_se_decodifica() {
        assert_eq!(
            ruta_desde_argumento("file:///tmp/a%20", &base()),
            Some(PathBuf::from("/tmp/a "))
        );
    }

    // ---- primer_ics ----

    #[test]
    fn el_primer_ics_que_existe_gana() {
        let t = Temporal::nuevo();
        let a = t.archivo("a.ics");
        let b = t.archivo("b.ics");
        let args = [b.to_str().unwrap(), a.to_str().unwrap()];
        assert_eq!(primer_ics(args, &t.0), Some(b));
    }

    #[test]
    fn un_archivo_que_no_es_ics_se_salta() {
        let t = Temporal::nuevo();
        let txt = t.archivo("notas.txt");
        let ics = t.archivo("a.ics");
        let args = [txt.to_str().unwrap(), ics.to_str().unwrap()];
        assert_eq!(primer_ics(args, &t.0), Some(ics));
    }

    #[test]
    fn un_ics_que_no_existe_se_salta() {
        let t = Temporal::nuevo();
        let ics = t.archivo("real.ics");
        let args = ["fantasma.ics", ics.to_str().unwrap()];
        assert_eq!(primer_ics(args, &t.0), Some(ics));
    }

    #[test]
    fn un_directorio_con_nombre_ics_no_cuenta() {
        let t = Temporal::nuevo();
        std::fs::create_dir(t.0.join("carpeta.ics")).unwrap();
        assert_eq!(primer_ics(["carpeta.ics"], &t.0), None);
    }

    #[test]
    fn la_extension_no_distingue_mayusculas() {
        let t = Temporal::nuevo();
        let ics = t.archivo("INVITACION.ICS");
        assert_eq!(primer_ics([ics.to_str().unwrap()], &t.0), Some(ics));
    }

    #[test]
    fn un_argumento_relativo_se_busca_en_la_base() {
        let t = Temporal::nuevo();
        let ics = t.archivo("rel.ics");
        assert_eq!(primer_ics(["rel.ics"], &t.0), Some(ics));
    }

    #[test]
    fn las_opciones_y_sin_argumentos_no_dan_nada() {
        let t = Temporal::nuevo();
        assert_eq!(primer_ics(["--no-sandbox"], &t.0), None);
        assert_eq!(primer_ics(Vec::<String>::new(), &t.0), None);
    }

    #[test]
    fn un_file_url_con_espacio_encuentra_el_archivo() {
        let t = Temporal::nuevo();
        let ics = t.archivo("con espacio.ics");
        let url = format!("file://{}", ics.to_str().unwrap().replace(' ', "%20"));
        assert_eq!(primer_ics([url.as_str()], &t.0), Some(ics));
    }

    // ---- evento_de_ics ----

    fn ical(cuerpo: &str) -> String {
        format!("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\n{cuerpo}END:VEVENT\r\nEND:VCALENDAR\r\n")
    }

    #[test]
    fn un_evento_con_hora_se_lee_en_utc() {
        let ev = evento_de_ics(&ical(
            "UID:u1\r\nSUMMARY:Reunión\r\nDTSTART:20260915T140000Z\r\nDTEND:20260915T150000Z\r\n",
        ))
        .unwrap();
        assert_eq!(ev.uid, "u1");
        assert_eq!(ev.title, "Reunión");
        assert!(!ev.all_day);
        assert_eq!(ev.start, "2026-09-15T14:00:00+00:00");
        assert_eq!(ev.end, "2026-09-15T15:00:00+00:00");
    }

    #[test]
    fn una_fecha_con_tzid_se_resuelve_a_utc() {
        let ev = evento_de_ics(&ical(
            "UID:u2\r\nSUMMARY:X\r\nDTSTART;TZID=America/Argentina/Buenos_Aires:20260915T140000\r\n",
        ))
        .unwrap();
        // Buenos Aires es UTC-3 todo el año.
        assert_eq!(ev.start, "2026-09-15T17:00:00+00:00");
        assert_eq!(ev.zone, "America/Argentina/Buenos_Aires");
    }

    #[test]
    fn sin_dtstart_no_hay_alta() {
        assert_eq!(
            evento_de_ics(&ical("UID:u3\r\nSUMMARY:Sin fecha\r\n")),
            None
        );
    }

    #[test]
    fn un_dtstart_ilegible_no_da_alta() {
        assert_eq!(
            evento_de_ics(&ical("UID:u3b\r\nSUMMARY:X\r\nDTSTART:no-es-una-fecha\r\n")),
            None
        );
    }

    #[test]
    fn una_hora_que_no_existe_en_su_zona_igual_da_alta() {
        // En Madrid el 29/03/2026 el reloj salta de las 02:00 a las 03:00: las
        // 02:30 no existen y se corren hacia adelante (03:30 CEST = 01:30Z), en
        // vez de perder el evento.
        let ev = evento_de_ics(&ical(
            "UID:u3c\r\nSUMMARY:X\r\nDTSTART;TZID=Europe/Madrid:20260329T023000\r\n",
        ))
        .unwrap();
        assert_eq!(ev.start, "2026-03-29T01:30:00+00:00");
    }

    #[test]
    fn sin_vevent_no_hay_alta() {
        assert_eq!(evento_de_ics("BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n"), None);
    }

    #[test]
    fn sin_dtend_el_fin_queda_vacio_aunque_haya_duracion() {
        let ev = evento_de_ics(&ical(
            "UID:u4\r\nSUMMARY:X\r\nDTSTART:20260915T140000Z\r\nDURATION:PT1H\r\n",
        ))
        .unwrap();
        assert_eq!(ev.end, "");
    }

    #[test]
    fn una_fecha_con_value_date_es_de_dia_completo() {
        let ev = evento_de_ics(&ical(
            "UID:u5\r\nSUMMARY:Feriado\r\nDTSTART;VALUE=DATE:20260915\r\nDTEND;VALUE=DATE:20260916\r\n",
        ))
        .unwrap();
        assert!(ev.all_day);
        let con_hora = evento_de_ics(&ical("UID:u6\r\nDTSTART:20260915T000000Z\r\n")).unwrap();
        assert!(!con_hora.all_day);
    }

    #[test]
    fn lugar_y_descripcion_salen_del_evento() {
        let ev = evento_de_ics(&ical(
            "UID:u7\r\nSUMMARY:X\r\nDTSTART:20260915T140000Z\r\nLOCATION:Sala 2\r\nDESCRIPTION:Traer el informe\r\n",
        ))
        .unwrap();
        assert_eq!(ev.location, "Sala 2");
        assert_eq!(ev.description, "Traer el informe");
    }

    #[test]
    fn la_descripcion_de_un_aviso_no_pisa_la_del_evento() {
        // La del VALARM viene antes que la del evento: si no se cuenta la
        // anidación, se tomaría la del aviso.
        let ev = evento_de_ics(&ical(
            "UID:u8\r\nSUMMARY:X\r\nDTSTART:20260915T140000Z\r\n\
             BEGIN:VALARM\r\nACTION:DISPLAY\r\nDESCRIPTION:Aviso\r\nEND:VALARM\r\n\
             DESCRIPTION:La reunión\r\n",
        ))
        .unwrap();
        assert_eq!(ev.description, "La reunión");
    }

    #[test]
    fn un_aviso_sin_descripcion_del_evento_no_la_inventa() {
        let ev = evento_de_ics(&ical(
            "UID:u9\r\nSUMMARY:X\r\nDTSTART:20260915T140000Z\r\n\
             BEGIN:VALARM\r\nDESCRIPTION:Aviso\r\nEND:VALARM\r\n",
        ))
        .unwrap();
        assert_eq!(ev.description, "");
    }

    #[test]
    fn de_cada_propiedad_se_toma_la_primera() {
        let ev = evento_de_ics(&ical(
            "UID:u10\r\nSUMMARY:X\r\nDTSTART:20260915T140000Z\r\n\
             LOCATION:Primero\r\nLOCATION:Segundo\r\nDESCRIPTION:Uno\r\nDESCRIPTION:Dos\r\n",
        ))
        .unwrap();
        assert_eq!(ev.location, "Primero");
        assert_eq!(ev.description, "Uno");
    }

    #[test]
    fn el_texto_extra_es_del_primer_evento() {
        let texto = "BEGIN:VCALENDAR\r\n\
            BEGIN:VEVENT\r\nUID:a\r\nDTSTART:20260915T140000Z\r\nLOCATION:Uno\r\nEND:VEVENT\r\n\
            BEGIN:VEVENT\r\nUID:b\r\nDTSTART:20260916T140000Z\r\nLOCATION:Dos\r\nDESCRIPTION:Del segundo\r\nEND:VEVENT\r\n\
            END:VCALENDAR\r\n";
        let ev = evento_de_ics(texto).unwrap();
        assert_eq!(ev.uid, "a");
        assert_eq!(ev.location, "Uno");
        assert_eq!(ev.description, "");
    }

    // ---- la entrada del menú ----

    #[test]
    fn la_entrada_del_menu_recibe_los_ics() {
        // Sin `MimeType` el gestor de archivos no ofrece el calendario, y sin
        // `%u` el `Exec` no le pasa el archivo: las dos son la promesa de abrir
        // un `.ics`, y ninguna falla al compilar si se pierde.
        let desktop = include_str!("../vasak-calendar.desktop.hbs");
        assert!(
            desktop.contains("\nExec={{exec}} %u\n"),
            "el Exec tiene que pasar la ruta con %u"
        );
        assert!(
            desktop.contains("\nMimeType=text/calendar;"),
            "falta declararse manejador de text/calendar"
        );
    }
}
