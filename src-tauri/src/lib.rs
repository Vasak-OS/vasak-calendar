//! Punto de entrada de una aplicación de VasakOS.
//!
//! Lo que hay acá no es decoración: cada pieza resuelve algo que en las
//! aplicaciones reales del escritorio se rompió al menos una vez.

// Los tests serializan el bus de D-Bus con un Mutex de `test_bus` que se
// sostiene a través de `.await`. Es intencional y seguro (un solo test a la
// vez); una versión nueva de clippy lo marca como `await_holding_lock`, así
// que se silencia sólo en los tests.
#![cfg_attr(test, allow(clippy::await_holding_lock))]

mod apertura;
mod caldav;
mod comandos;
mod commands;
mod cuentas;
mod dav;
mod instancia_unica;
mod locales;
mod recurrence;
mod reloj;
mod store;
mod store_access;
#[cfg(test)]
mod test_bus;
mod ventana;
mod zonas;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // El `.ics` del arranque, hasta que el frontend lo venga a buscar.
        .manage(apertura::AperturaPendiente::default())
        // El idioma de la sesión. **Con la ruta explícita de los catálogos**:
        // el plugin sólo prueba rutas relativas al ejecutable y al directorio
        // de trabajo, y ninguna existe cuando el binario está en /usr/bin. Sin
        // esto, un paquete instalado muestra las claves crudas
        // («views.home.title») en lugar de los textos. Ver `locales.rs`.
        .plugin(tauri_plugin_i18n_vsk::init_with_path(
            Some(locales::idioma_del_sistema()),
            locales::directorio(),
        ))
        // El clic derecho abre el menú de VasakOS y no el del motor del
        // navegador, que ofrece «Recargar» e «Inspeccionar elemento».
        // El diario del sistema, con el nombre de esta aplicación. Va **primero**
        // de todos los plugins: instala el gancho de pánico, y un pánico mientras
        // arranca otro plugin es de los más probables y de los que menos rastro
        // dejan — sin esto, sólo queda un volcado de núcleo sin símbolos.
        .plugin(tauri_plugin_vsk_journal::init())
        // **Una sola ventana de calendario, siempre.** Abrir la aplicación
        // estando ya abierta levanta la que hay en vez de dejar otra al lado:
        // sin esto, cada «Abrir» del aviso de calendario nuevo que muestra
        // `vasak-accounts-sync` apilaría un segundo backend entero —otro WebKit
        // con otra copia del mismo mes— en el escritorio.
        //
        // Va **después** del diario y no primero, que es lo que recomienda el
        // plugin: lo único que hace una segunda instancia antes de morirse es
        // instalar el gancho de pánico, y a cambio se conserva la garantía de
        // que un pánico durante el arranque deja rastro.
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            instancia_unica::traer_al_frente(app);
            apertura::atender(app, &argv, std::path::Path::new(&cwd));
        }))
        .plugin(tauri_plugin_vsk_contextual_menu::init())
        .plugin(tauri_plugin_config_manager::init())
        .plugin(tauri_plugin_vicons::init())
        .plugin(tauri_plugin_shell::init())
        // El almacén del sistema: comprueba al sincronizador, atiende
        // «Actualizar» y el estado, y avisa de lo nuevo del calendario.
        .plugin(tauri_plugin_vsk_store::init(&["calendar"]))
        .invoke_handler(tauri::generate_handler![
            comandos::listar_cuentas,
            comandos::account_events,
            comandos::store_events,
            comandos::put_event,
            comandos::delete_event,
            comandos::set_calendar_color,
            comandos::store_tasks,
            comandos::put_task,
            comandos::delete_task,
            comandos::list_conflicts,
            comandos::get_conflict,
            comandos::get_event,
            comandos::resolve_conflict,
            store_access::request_calendar_access_again,
            reloj::zona_del_sistema,
            apertura::tomar_ics_pendiente,
            commands::webkit::tune_webview,
        ])
        // El aviso de que la máquina cambió de huso. Va acá y no en la ventana
        // porque el motor de JavaScript se queda con la zona que leyó al
        // arrancar: ver la cabecera de `reloj.rs`.
        .setup(|app| {
            reloj::escuchar(app.handle().clone());
            // La ventana nace oculta y la muestra el frontend cuando ya tiene los
            // textos y el tema. Esto la muestra igual si el frontend nunca llega:
            // ver `ventana.rs`.
            apertura::guardar_el_del_arranque(app.handle());
            ventana::mostrar_aunque_el_frontend_falle(app.handle().clone());
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error al ejecutar la aplicación");
}
