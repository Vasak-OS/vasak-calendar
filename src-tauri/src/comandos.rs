//! Lo que la ventana le puede pedir al programa.
//!
//! Lee —qué cuentas tienen calendarios, qué eventos hay en un rango— y
//! **escribe**: crear, editar y borrar eventos, que van al almacén del sistema
//! por el mismo cliente comprobado del plugin (ver `store.rs`). La lógica
//! probable vive en `store.rs`; acá quedan los comandos, que son el puente con
//! la ventana.
//!
//! ── Por qué un fallo no tira todo ───────────────────────────────────────────
//!
//! Alguien puede tener tres calendarios y que uno esté roto: el servidor lo
//! devuelve en la lista pero después no lo sirve, o una cuenta de las dos
//! conectadas venció. Si un fallo cortara la carga, el mes aparecería vacío y la
//! persona no tendría forma de saber que sus otros dos calendarios sí andaban.
//! Así que se devuelve lo que se pudo leer **junto con** lo que falló, y la
//! ventana muestra las dos cosas.

use chrono::{DateTime, Utc};
use serde::Serialize;
use tauri_plugin_vsk_journal::DiarioExt;

use crate::caldav::{self, Calendario, Event};
use crate::cuentas::{self, CuentaConCalendario};
use crate::recurrence::Window;
use crate::store::{self, StoreReading};
use tauri_plugin_vsk_store::StoreExt;

/// Un evento y de qué calendario salió.
///
/// El calendario va pegado al evento porque es lo que le da color en la
/// cuadrícula: sin eso, dos reuniones del mismo día se ven idénticas aunque una
/// sea del trabajo y la otra de casa.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct EventInCalendar {
    #[serde(flatten)]
    pub event: Event,
    pub calendar: String,
    pub color: Option<String>,
    /// El `COLOR` propio del evento, si lo trae: pisa al del calendario en la
    /// marca del costado. Sólo lo da el almacén; el camino de cada cuenta no lo
    /// lee del servidor.
    pub event_color: Option<String>,
    /// Las `CATEGORIES` del evento. Vacías en el camino de cada cuenta, por la
    /// misma razón.
    pub categories: Vec<String>,
    /// El objetivo al que pertenece el bloque (`X-VASAK-GOAL`), para agrupar los
    /// bloques de un hábito y contar «2 de 3» (`vasak-calendar#10`). `None` en un
    /// evento común y en el camino de cada cuenta, que no lo lee.
    pub goal: Option<String>,
    /// Si el bloque está marcado hecho (`X-VASAK-GOAL-DONE`): el progreso lo cuenta
    /// y la reubicación mira si un bloque pasado quedó sin hacer (`vasak-calendar#10`,
    /// Fase 3). `false` en un evento común y en el camino de cada cuenta.
    pub goal_done: bool,
    /// El ETag del evento, para editarlo con precondición (`if_match`). Vacío
    /// cuando el evento no viene del almacén —el camino de cada cuenta lee del
    /// servidor directo, que no da uno que sirva de precondición al almacén— o
    /// cuando es una creación local sin confirmar: en los dos casos, no se puede
    /// editar todavía.
    pub etag: String,
    /// El estado de sincronización: `synced`, `pending` (sin sincronizar) o
    /// `conflict`. El camino de cada cuenta lee del servidor, así que es siempre
    /// `synced`: no hay cola local que pueda quedar pendiente o en conflicto.
    pub sync_state: String,
}

/// Lo que se pudo leer de una cuenta, y lo que no.
#[derive(Debug, Clone, Serialize, Default, PartialEq, Eq)]
pub struct LecturaDeCuenta {
    pub calendarios: Vec<Calendario>,
    pub eventos: Vec<EventInCalendar>,
    /// Los calendarios que no se pudieron leer, con el motivo. Vacío si salió
    /// todo bien.
    pub fallos: Vec<String>,
}

/// Las cuentas conectadas que tienen calendarios.
///
/// No pide permiso: son metadatos y el servicio ya acota lo que devuelve a quien
/// pregunta. El diálogo aparece al leer los eventos, que es cuando hace falta la
/// credencial.
#[tauri::command]
pub async fn listar_cuentas() -> Result<Vec<CuentaConCalendario>, String> {
    cuentas::cuentas().await
}

/// Los eventos de una cuenta entre dos momentos, con las series expandidas.
///
/// `from` y `to` llegan en ISO 8601 desde la ventana, que es quien sabe qué
/// mes está mirando y en qué zona horaria vive la persona.
///
/// Lo que no se pudo expandir va al diario del sistema con el motivo, y no a
/// la ventana: el evento ya sale marcado con `shown_once`, que es lo que la
/// persona necesita ver, y la regla que no se entendió es para quien lo
/// investigue.
#[tauri::command]
pub async fn account_events<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    account_id: String,
    from: String,
    to: String,
) -> Result<LecturaDeCuenta, String> {
    let (start, end) = rango(&from, &to)?;
    let window = Window { start, end };

    let credencial = cuentas::credencial_de(&account_id).await?;
    let calendarios = caldav::calendarios(&credencial).await?;

    let mut lectura = LecturaDeCuenta {
        calendarios: calendarios.clone(),
        ..Default::default()
    };

    for calendario in &calendarios {
        match caldav::events(&credencial, &calendario.url, window).await {
            Ok(expansion) => {
                for note in &expansion.notes {
                    app.diario()
                        .informacion(&format!("{}: {note}", calendario.nombre));
                }
                lectura
                    .eventos
                    .extend(expansion.events.into_iter().map(|event| EventInCalendar {
                        event,
                        calendar: calendario.url.clone(),
                        color: calendario.color.clone(),
                        event_color: None,
                        categories: Vec::new(),
                        goal: None,
                        goal_done: false,
                        // Leído del servidor directo: no hay ETag del almacén con
                        // que editar ni cola local que quede pendiente.
                        etag: String::new(),
                        sync_state: "synced".to_string(),
                    }))
            }
            // Nombre y motivo: «falló un calendario» no le dice a nadie cuál de
            // los suyos le falta.
            Err(e) => lectura.fallos.push(format!("{}: {e}", calendario.nombre)),
        }
    }

    Ok(lectura)
}

/// Los eventos de **todas** las cuentas entre dos momentos, del almacén del
/// sistema: ya sincronizados y con las series expandidas, sin esperar a la
/// red. Con `available: false` la ventana lee como antes, cuenta por cuenta.
#[tauri::command]
pub async fn store_events<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    from: String,
    to: String,
) -> Result<StoreReading, String> {
    // Se valida igual que el camino de cada cuenta: un rango dado vuelta se ve
    // igual que un mes vacío.
    rango(&from, &to)?;
    store::read_events(&app.store(), &from, &to).await
}

/// Crea o edita un evento en el almacén del sistema.
///
/// `if_match` vacío **crea** (el `payload` no lleva `id`); con un ETag **edita**
/// el evento cuyo `id` local va en el `payload`. El `payload` es el parche JSON
/// que arma la ventana (ver `store::put_event`). Devuelve el id global del
/// evento escrito, que la ventana usa para reflejarlo mientras llega el aviso de
/// cambios del almacén.
#[tauri::command]
pub async fn put_event<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    account_id: String,
    calendar_id: String,
    payload: String,
    if_match: String,
) -> Result<store::WriteResult, String> {
    store::put_event(&app.store(), &account_id, &calendar_id, &payload, &if_match).await
}

/// Borra un evento del almacén del sistema.
///
/// `event_id` es el número local del objeto; `if_match` vacío borra sin
/// precondición, con un ETag sólo si el recurso no cambió desde él. El almacén
/// encola el borrado y avisa; la ventana relee con ese aviso.
#[tauri::command]
pub async fn delete_event<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    account_id: String,
    event_id: String,
    if_match: String,
) -> Result<(), String> {
    store::delete_event(&app.store(), &account_id, &event_id, &if_match).await
}

/// Fija el color de un calendario del almacén del sistema.
///
/// `calendar_id` es el número local del calendario; `color` es `#RRGGBB` o
/// `#RRGGBBAA` (el almacén lo valida). Actualiza el color local y encola el
/// cambio hacia el servidor; la ventana relee con el aviso del área.
#[tauri::command]
pub async fn set_calendar_color<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    account_id: String,
    calendar_id: String,
    color: String,
) -> Result<(), String> {
    store::set_calendar_color(&app.store(), &account_id, &calendar_id, &color).await
}

/// El detalle de un evento (organizador y asistentes) por su id global, como el
/// JSON del almacén. `occurrence_id` vacío pide el evento maestro.
#[tauri::command]
pub async fn get_event<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    event_id: String,
    occurrence_id: String,
) -> Result<String, String> {
    store::get_event(&app.store(), &event_id, &occurrence_id).await
}

/// Los eventos del calendario de una cuenta que chocaron con el servidor y
/// esperan que la persona los resuelva. Lo mínimo para la lista; la comparación
/// va con [`get_conflict`].
#[tauri::command]
pub async fn list_conflicts<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    account_id: String,
) -> Result<Vec<store::ConflictSummary>, String> {
    store::list_conflicts(&app.store(), &account_id).await
}

/// La comparación «la mía / la del servidor» de un evento en conflicto, por su
/// id local. `None` si ese id ya no está en conflicto.
#[tauri::command]
pub async fn get_conflict<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    account_id: String,
    id: String,
) -> Result<Option<store::ConflictComparison>, String> {
    store::get_conflict(&app.store(), &account_id, &id).await
}

/// Resuelve un conflicto: `keep_local` deja que mi versión pise a la del
/// servidor, `take_server` adopta la del servidor. El almacén avisa con su señal
/// de cambios y la ventana relee.
#[tauri::command]
pub async fn resolve_conflict<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    account_id: String,
    id: String,
    choice: String,
) -> Result<(), String> {
    store::resolve_conflict(&app.store(), &account_id, &id, &choice).await
}

/// Las tareas (`VTODO`) de **todas** las cuentas, del almacén del sistema: ya
/// sincronizadas, sin esperar a la red. `include_completed` decide si entran las
/// terminadas. Con `available: false` el almacén todavía no tiene ninguna lista
/// de tareas y la ventana muestra que no hay nada.
#[tauri::command]
pub async fn store_tasks<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    include_completed: bool,
) -> Result<store::TaskReading, String> {
    store::read_tasks(&app.store(), include_completed).await
}

/// Crea o edita una tarea en el almacén del sistema.
///
/// `if_match` vacío **crea** (el `payload` no lleva `id`); con un ETag **edita**
/// la tarea cuyo `id` local va en el `payload`. Completar una tarea es editar con
/// el parche que fija el estado y el porcentaje. Devuelve el id global de la tarea
/// escrita.
#[tauri::command]
pub async fn put_task<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    account_id: String,
    calendar_id: String,
    payload: String,
    if_match: String,
) -> Result<store::TaskWriteResult, String> {
    store::put_task(&app.store(), &account_id, &calendar_id, &payload, &if_match).await
}

/// Borra una tarea del almacén del sistema.
///
/// `task_id` es el número local del objeto; `if_match` vacío borra sin
/// precondición, con un ETag sólo si el recurso no cambió desde él. El almacén
/// encola el borrado y avisa; la ventana relee con ese aviso.
#[tauri::command]
pub async fn delete_task<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    account_id: String,
    task_id: String,
    if_match: String,
) -> Result<(), String> {
    store::delete_task(&app.store(), &account_id, &task_id, &if_match).await
}

/// Lee el rango que mandó la ventana.
///
/// Se valida acá y no más adentro porque un rango dado vuelta —el fin antes que
/// el comienzo— hace que el servidor devuelva vacío sin decir nada, y eso se ve
/// igual que un mes sin eventos.
fn rango(desde: &str, hasta: &str) -> Result<(DateTime<Utc>, DateTime<Utc>), String> {
    let momento = |texto: &str| {
        DateTime::parse_from_rfc3339(texto)
            .map(|m| m.with_timezone(&Utc))
            .map_err(|e| format!("«{texto}» no es una fecha válida: {e}"))
    };

    let desde = momento(desde)?;
    let hasta = momento(hasta)?;
    if hasta <= desde {
        return Err(format!(
            "el rango termina antes de empezar: {desde} → {hasta}"
        ));
    }
    Ok((desde, hasta))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn el_rango_se_lee_en_utc() {
        // La ventana manda la hora local con su desfase; acá tiene que quedar en
        // UTC, que es lo único que entiende un servidor CalDAV.
        let (desde, hasta) =
            rango("2026-09-01T00:00:00-03:00", "2026-10-01T00:00:00-03:00").unwrap();
        assert_eq!(desde.to_rfc3339(), "2026-09-01T03:00:00+00:00");
        assert_eq!(hasta.to_rfc3339(), "2026-10-01T03:00:00+00:00");
    }

    /// Un rango dado vuelta hace que el servidor devuelva vacío sin decir nada,
    /// y eso se ve igual que un mes sin eventos.
    #[test]
    fn un_rango_dado_vuelta_se_rechaza() {
        let error = rango("2026-10-01T00:00:00Z", "2026-09-01T00:00:00Z").unwrap_err();
        assert!(error.contains("termina antes"), "{error}");

        // Y uno de largo cero tampoco sirve: no puede haber nada adentro.
        assert!(rango("2026-09-01T00:00:00Z", "2026-09-01T00:00:00Z").is_err());
    }

    /// Al almacén tampoco le llega un rango dado vuelta o que no es fecha: el
    /// comando lo rechaza antes de tocar el bus, con el mismo motivo que el
    /// camino de cada cuenta. Si llegara, el error sería el del bus (o un mes
    /// vacío), y la persona no sabría que el problema es el rango.
    #[test]
    ///
    /// La aplicación de prueba no registra el plugin del almacén: si el comando
    /// lo tocara antes de validar, `app.store()` entraría en pánico por un
    /// estado que no está, y la prueba lo vería.
    fn el_almacen_rechaza_el_rango_antes_de_llamar_al_bus() {
        let app = tauri::test::mock_app();
        let dado_vuelta = tauri::async_runtime::block_on(store_events(
            app.handle().clone(),
            "2026-10-01T00:00:00Z".into(),
            "2026-09-01T00:00:00Z".into(),
        ))
        .unwrap_err();
        assert!(dado_vuelta.contains("termina antes"), "{dado_vuelta}");

        let basura = tauri::async_runtime::block_on(store_events(
            app.handle().clone(),
            "mañana".into(),
            "2026-09-01T00:00:00Z".into(),
        ))
        .unwrap_err();
        assert!(basura.contains("no es una fecha válida"), "{basura}");
    }

    #[test]
    fn una_fecha_que_no_es_fecha_se_rechaza() {
        for basura in ["", "mañana", "2026-09-01", "01/09/2026"] {
            assert!(rango(basura, "2026-10-01T00:00:00Z").is_err(), "{basura:?}");
        }
    }

    /// El calendario viaja pegado al evento: es lo que le da color en la
    /// cuadrícula, y sin eso dos reuniones del mismo día se ven idénticas aunque
    /// una sea del trabajo y la otra de casa.
    #[test]
    fn el_evento_sale_con_su_calendario() {
        let evento = EventInCalendar {
            event: Event {
                uid: "a".into(),
                title: "Reunión".into(),
                start: "2026-09-15T14:00:00+00:00".into(),
                end: "2026-09-15T15:00:00+00:00".into(),
                all_day: false,
                recurring: true,
                shown_once: false,
                zone: "Europe/Madrid".into(),
            },
            calendar: "https://nube.ejemplo.com/dav/calendars/ana/trabajo/".into(),
            color: Some("#FF5733".into()),
            event_color: Some("#33AAFF".into()),
            categories: vec!["Trabajo".into()],
            goal: None,
            goal_done: false,
            etag: String::new(),
            sync_state: "synced".into(),
        };

        let json = serde_json::to_value(&evento).unwrap();
        // Aplanado: la ventana recibe un objeto y no un evento adentro de otro.
        assert_eq!(json["title"], "Reunión");
        assert_eq!(json["color"], "#FF5733");
        // El color propio del evento y sus categorías viajan con los nombres
        // que lee `src/tools/mes.ts`.
        assert_eq!(json["event_color"], "#33AAFF");
        assert_eq!(json["categories"], serde_json::json!(["Trabajo"]));
        assert!(json["calendar"].as_str().unwrap().ends_with("/trabajo/"));
        // El estado de sincronización viaja aplanado, con el nombre que lee la
        // ventana.
        assert_eq!(json["sync_state"], "synced");
        assert_eq!(json["etag"], "");
        // Los nombres que lee `src/tools/mes.ts`, tal cual: Tauri no los
        // convierte, y uno que no coincide llega como `undefined` sin error.
        for campo in [
            "uid",
            "start",
            "end",
            "all_day",
            "recurring",
            "shown_once",
            "zone",
        ] {
            assert!(json.get(campo).is_some(), "falta {campo}: {json}");
        }
    }

    /// Un calendario roto no puede vaciar el mes: la persona tiene que ver los
    /// que sí andan y enterarse de cuál le falta.
    #[test]
    fn una_lectura_puede_traer_eventos_y_fallos_a_la_vez() {
        let lectura = LecturaDeCuenta {
            calendarios: vec![Calendario {
                url: "https://x/a/".into(),
                nombre: "Personal".into(),
                color: None,
            }],
            eventos: Vec::new(),
            fallos: vec!["Trabajo: el servidor respondió 500".into()],
        };

        let json = serde_json::to_value(&lectura).unwrap();
        assert_eq!(json["fallos"].as_array().unwrap().len(), 1);
        // El nombre del calendario que falló va en el mensaje: «falló un
        // calendario» no le dice a nadie cuál de los suyos le falta.
        assert!(json["fallos"][0].as_str().unwrap().starts_with("Trabajo:"));
    }

    /// Un almacén de mentira que sólo atiende `SetCalendarColor` y anota qué le
    /// llegó.
    struct ColorStore {
        calls: crate::test_bus::Calls,
        fail: bool,
    }

    #[zbus::interface(name = "ar.net.vasak.os.AccountsStore")]
    impl ColorStore {
        fn set_calendar_color(
            &self,
            account_id: String,
            calendar_id: String,
            color: String,
        ) -> zbus::fdo::Result<String> {
            self.calls.push(format!(
                "SetCalendarColor {account_id} {calendar_id} {color}"
            ));
            if self.fail {
                return Err(zbus::fdo::Error::InvalidArgs("el color no sirve".into()));
            }
            Ok("{}".to_string())
        }
    }

    /// Una aplicación de prueba con el cliente del almacén ya registrado, sin
    /// arrancar el plugin entero (que se engancha al bus real).
    fn app_con_almacen() -> tauri::App<tauri::test::MockRuntime> {
        use tauri::Manager;
        let app = tauri::test::mock_app();
        app.manage(std::sync::Arc::new(crate::test_bus::client(true)));
        app
    }

    /// El comando reenvía al almacén la cuenta, el calendario y el color tal cual
    /// los mandó la ventana.
    #[tokio::test]
    async fn el_comando_de_color_reenvia_al_almacen() {
        let _turno = crate::test_bus::exclusive();
        let bus = crate::test_bus::PrivateBus::start();
        let calls = crate::test_bus::Calls::default();
        let _servicio = bus
            .serve(
                tauri_plugin_vsk_store::client::PATH,
                ColorStore {
                    calls: calls.clone(),
                    fail: false,
                },
            )
            .await;
        let app = app_con_almacen();

        set_calendar_color(
            app.handle().clone(),
            "google".into(),
            "7".into(),
            "#FF8800".into(),
        )
        .await
        .unwrap();

        assert_eq!(
            calls.taken(),
            ["SetCalendarColor google 7 #FF8800".to_string()]
        );
    }

    /// Si el almacén rechaza el color, el motivo llega a la ventana como texto.
    #[tokio::test]
    async fn el_comando_de_color_propaga_el_rechazo_del_almacen() {
        let _turno = crate::test_bus::exclusive();
        let bus = crate::test_bus::PrivateBus::start();
        let _servicio = bus
            .serve(
                tauri_plugin_vsk_store::client::PATH,
                ColorStore {
                    calls: Default::default(),
                    fail: true,
                },
            )
            .await;
        let app = app_con_almacen();

        let error = set_calendar_color(
            app.handle().clone(),
            "google".into(),
            "7".into(),
            "rojo".into(),
        )
        .await
        .unwrap_err();
        assert!(!error.is_empty(), "el error no puede ser vacío");
    }
}
